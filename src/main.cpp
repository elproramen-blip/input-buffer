#include <Geode/Geode.hpp>
#include <Geode/modify/PlayLayer.hpp>
#include <Geode/modify/GJBaseGameLayer.hpp>
#include <Geode/ui/Notification.hpp>

using namespace geode::prelude;

// =============================================================================
// Input Buffer + Path Finder
//
// Every frame (before the game steps), we:
//   1. Save the full game state with a checkpoint (same thing practice mode uses).
//   2. Simulate the next N frames with a few different input plans:
//        - "yours"   : keep doing whatever you're doing right now
//        - "tap"     : press now, release after a few frames
//        - "hold"    : hold the whole time
//        - "release" : let go the whole time
//   3. Restore the saved state, so nothing actually happened.
//   4. Draw the predicted path, and (if auto-click is on) take over the button
//      only when your plan dies but another plan survives.
//
// Deaths are never cancelled any more, so there's no noclip: if no plan can
// save you, you die normally.
// =============================================================================

static bool g_simulating = false;  // true while running a look-ahead simulation
static bool g_simDied = false;     // a simulated player died
static bool g_simFinished = false; // simulation reached the end of the level
static bool g_autoInput = false;   // true while the bot is sending an input
static bool g_botActive = false;   // bot currently controls the button
static bool g_userHolding = false; // what YOU are physically pressing (player 1)
static bool g_gameHeld = false;    // what the game currently thinks is held

// ---- settings ---------------------------------------------------------------

static bool settingBool(char const* key) {
    return Mod::get()->getSettingValue<bool>(key);
}

static int settingInt(char const* key) {
    return static_cast<int>(Mod::get()->getSettingValue<int64_t>(key));
}

// ---- input-related player state that checkpoints don't save ----------------

struct InputSnapshot {
    std::map<int, bool> holdingButtons;
    std::unordered_set<int> touchedRings;
    bool jumpBuffered = false;
    bool wasJumpBuffered = false;
    unsigned char stateJumpBuffered = 0;
    bool statePreJump = false;
    bool touchedRing = false;

    void save(PlayerObject* p) {
        if (!p) return;
        holdingButtons = p->m_holdingButtons;
        touchedRings = p->m_touchedRings;
        jumpBuffered = p->m_jumpBuffered;
        wasJumpBuffered = p->m_wasJumpBuffered;
        stateJumpBuffered = p->m_stateJumpBuffered;
        statePreJump = p->m_statePreJump;
        touchedRing = p->m_touchedRing;
    }

    void load(PlayerObject* p) const {
        if (!p) return;
        p->m_holdingButtons = holdingButtons;
        p->m_touchedRings = touchedRings;
        p->m_jumpBuffered = jumpBuffered;
        p->m_wasJumpBuffered = wasJumpBuffered;
        p->m_stateJumpBuffered = stateJumpBuffered;
        p->m_statePreJump = statePreJump;
        p->m_touchedRing = touchedRing;
    }
};

// ---- PlayLayer --------------------------------------------------------------

class $modify(BufferPlayLayer, PlayLayer) {
    struct Fields {
        CCDrawNode* pathNode = nullptr;
        std::vector<bool> committed; // bot's current plan
        size_t commitPos = 0;
        int frameCounter = 0;
        bool usedThisAttempt = false;
        bool originalTestMode = false;
        bool rewindChecked = false; // tested that rewinding works this attempt
        bool rewindBroken = false;  // rewinding doesn't work: path finder off
    };

    bool init(GJGameLevel* level, bool dontCreateObjects) {
        if (!PlayLayer::init(level, dontCreateObjects)) return false;
        auto f = m_fields.self();
        f->originalTestMode = m_isTestMode;
        f->pathNode = CCDrawNode::create();
        if (m_objectLayer) m_objectLayer->addChild(f->pathNode, 9999);
        g_botActive = false;
        g_gameHeld = false;
        return true;
    }

    // ---- bot control helpers ------------------------------------------------

    void setGameHeld(bool down) {
        if (down == g_gameHeld) return;
        g_autoInput = true;
        this->handleButton(down, 1, true);
        g_autoInput = false;
        g_gameHeld = down;
    }

    void releaseControl() {
        auto f = m_fields.self();
        f->committed.clear();
        f->commitPos = 0;
        if (g_botActive) {
            g_botActive = false;
            setGameHeld(g_userHolding); // give the button back to you
        }
    }

    void clearPath() {
        if (auto node = m_fields->pathNode) node->clear();
    }

    // ---- rewind helpers -----------------------------------------------------
    // GD's checkpoint system is built for practice mode, so we turn the
    // practice flag on only while saving/loading a checkpoint.

    CheckpointObject* saveState() {
        bool prev = m_isPracticeMode;
        m_isPracticeMode = true;
        auto cp = this->createCheckpoint();
        m_isPracticeMode = prev;
        return cp;
    }

    void loadState(CheckpointObject* cp) {
        bool prev = m_isPracticeMode;
        m_isPracticeMode = true;
        this->loadFromCheckpoint(cp);
        m_isPracticeMode = prev;
    }

    // physics timing values that checkpoints don't store
    struct TimingSnapshot {
        double extraDelta;
        int currentStep;
        int tickIndex;
    };

    TimingSnapshot saveTiming() {
        return TimingSnapshot{m_extraDelta, m_currentStep, m_tickIndex};
    }

    void loadTiming(TimingSnapshot const& t) {
        m_extraDelta = t.extraDelta;
        m_currentStep = t.currentStep;
        m_tickIndex = t.tickIndex;
    }

    bool sameSpot(CCPoint a, CCPoint b) {
        return std::abs(a.x - b.x) < 0.01f && std::abs(a.y - b.y) < 0.01f;
    }

    void disablePathfinder() {
        auto f = m_fields.self();
        f->rewindBroken = true;
        releaseControl();
        clearPath();
        Notification::create(
            "Input Buffer: can't rewind here, path finder turned off",
            NotificationIcon::Warning
        )->show();
    }

    // ---- simulation ---------------------------------------------------------

    // Returns how many frames the plan survives (plan.size() = survived all).
    // Fills `path` with player 1's positions.
    size_t simulatePlan(
        CheckpointObject* cp, std::vector<bool> const& plan, bool startHeld, float dt,
        InputSnapshot const& s1, InputSnapshot const& s2, TimingSnapshot const& timing,
        std::vector<CCPoint>& path
    ) {
        loadState(cp);
        loadTiming(timing);
        s1.load(m_player1);
        s2.load(m_player2);
        m_queuedButtons.clear();

        path.clear();
        path.push_back(m_player1->getPosition());
        g_simDied = false;
        g_simFinished = false;

        bool held = startHeld;
        for (size_t i = 0; i < plan.size(); i++) {
            if (plan[i] != held) {
                this->handleButton(plan[i], 1, true);
                held = plan[i];
            }
            GJBaseGameLayer::update(dt);
            path.push_back(m_player1->getPosition());

            if (g_simDied) return i;
            if (g_simFinished || m_levelEndAnimationStarted) return plan.size();
        }
        return plan.size();
    }

    void drawPath(std::vector<CCPoint> const& path, ccColor4F color, bool deathMark) {
        auto node = m_fields->pathNode;
        if (!node || path.size() < 2) return;
        for (size_t i = 1; i < path.size(); i++) {
            node->drawSegment(path[i - 1], path[i], 1.5f, color);
        }
        if (deathMark) {
            node->drawDot(path.back(), 5.f, ccColor4F{1.f, 0.1f, 0.1f, 1.f});
        }
    }

    void drawPressPoints(std::vector<CCPoint> const& path, std::vector<bool> const& plan, bool startHeld) {
        auto node = m_fields->pathNode;
        if (!node) return;
        bool prev = startHeld;
        for (size_t i = 0; i < plan.size() && i < path.size(); i++) {
            if (plan[i] && !prev) {
                node->drawDot(path[i], 4.f, ccColor4F{1.f, 0.9f, 0.1f, 1.f});
            }
            prev = plan[i];
        }
    }

    // ---- main path finder (runs once per real frame, before the game steps) --

    void runPathfinder(float dt) {
        auto f = m_fields.self();

        bool enabled = settingBool("enabled");
        bool showPath = settingBool("show-path");
        bool autoClick = settingBool("auto-click");

        if (!enabled || (!showPath && !autoClick)) {
            releaseControl();
            clearPath();
            return;
        }

        // things the path finder doesn't handle
        if (!m_player1 || m_player1->m_isDead || m_isPlatformer || m_hasCompletedLevel ||
            m_levelEndAnimationStarted ||
            (m_levelSettings && m_levelSettings->m_twoPlayerMode)) {
            releaseControl();
            clearPath();
            return;
        }

        if (f->rewindBroken) return;

        int checkEvery = std::max(1, settingInt("check-every"));
        f->frameCounter++;

        // Between checks, just keep following the bot's plan.
        if (f->frameCounter % checkEvery != 0) {
            if (!f->committed.empty()) {
                if (f->commitPos < f->committed.size()) {
                    setGameHeld(f->committed[f->commitPos++]);
                } else {
                    releaseControl();
                }
            }
            return;
        }

        size_t horizon = static_cast<size_t>(std::max(1, settingInt("lookahead")));
        size_t tapLen = static_cast<size_t>(std::max(1, settingInt("tap-length")));

        // ---- build candidate plans ----
        std::vector<bool> yours(horizon, g_userHolding);

        std::vector<bool> current; // the bot's plan, continued
        bool hasCurrent = false;
        if (!f->committed.empty() && f->commitPos < f->committed.size()) {
            current.assign(f->committed.begin() + f->commitPos, f->committed.end());
            current.resize(horizon, false);
            hasCurrent = true;
        }

        std::vector<bool> tap(horizon, false);
        for (size_t i = 0; i < tapLen && i < horizon; i++) tap[i] = true;
        std::vector<bool> hold(horizon, true);
        std::vector<bool> release(horizon, false);

        // ---- save state ----
        auto cp = saveState();
        if (!cp) {
            disablePathfinder();
            return;
        }
        cp->retain();

        InputSnapshot s1, s2;
        s1.save(m_player1);
        s2.save(m_player2);
        TimingSnapshot timing = saveTiming();
        bool savedEndAnim = m_levelEndAnimationStarted;
        bool startHeld = g_gameHeld;
        CCPoint startPos = m_player1->getPosition();
        double startTime = m_gameState.m_levelTime;

        g_simulating = true;

        // Safety test (once per attempt): step 1 frame, rewind, and make sure
        // we really went back. If not, turn the path finder off so the level
        // can't run ahead.
        if (!f->rewindChecked) {
            f->rewindChecked = true;
            GJBaseGameLayer::update(dt);
            loadState(cp);
            loadTiming(timing);
            s1.load(m_player1);
            s2.load(m_player2);
            m_queuedButtons.clear();
            bool ok = sameSpot(m_player1->getPosition(), startPos) &&
                      std::abs(m_gameState.m_levelTime - startTime) < 1e-6;
            if (!ok) {
                g_simulating = false;
                m_levelEndAnimationStarted = savedEndAnim;
                cp->release();
                disablePathfinder();
                return;
            }
        }

        std::vector<CCPoint> yoursPath, bestPath, tmpPath;
        size_t yoursSurvive = simulatePlan(cp, yours, startHeld, dt, s1, s2, timing, yoursPath);
        bool yoursOk = yoursSurvive >= horizon;

        std::vector<bool> const* best = nullptr;
        size_t bestSurvive = 0;

        if (!yoursOk) {
            std::vector<std::vector<bool> const*> options;
            if (hasCurrent) options.push_back(&current);
            options.push_back(&tap);
            options.push_back(&hold);
            options.push_back(&release);

            for (auto opt : options) {
                if (*opt == yours) continue;
                size_t s = simulatePlan(cp, *opt, startHeld, dt, s1, s2, timing, tmpPath);
                if (s > bestSurvive || !best) {
                    best = opt;
                    bestSurvive = s;
                    bestPath = tmpPath;
                }
                if (s >= horizon) break; // found a safe plan
            }
        }

        // ---- restore real state ----
        loadState(cp);
        loadTiming(timing);
        s1.load(m_player1);
        s2.load(m_player2);
        m_queuedButtons.clear();
        m_levelEndAnimationStarted = savedEndAnim;
        g_simDied = false;
        g_simFinished = false;
        g_simulating = false;
        cp->release();

        // if the rewind ever fails, stop instead of letting the level run ahead
        if (!sameSpot(m_player1->getPosition(), startPos) ||
            std::abs(m_gameState.m_levelTime - startTime) > 1e-6) {
            disablePathfinder();
            return;
        }

        // ---- draw ----
        clearPath();
        if (showPath) {
            drawPath(
                yoursPath,
                yoursOk ? ccColor4F{0.2f, 1.f, 0.3f, 0.9f} : ccColor4F{1.f, 0.25f, 0.25f, 0.9f},
                !yoursOk
            );
            if (best) {
                bool bestOk = bestSurvive >= horizon;
                drawPath(bestPath, ccColor4F{0.2f, 0.7f, 1.f, 0.9f}, !bestOk);
                drawPressPoints(bestPath, *best, startHeld);
            }
            f->usedThisAttempt = true;
        }

        // ---- act ----
        if (!autoClick) {
            releaseControl();
            return;
        }

        bool takeOver = best && !yoursOk && bestSurvive > yoursSurvive;
        if (!takeOver) {
            // your input is safe (or nothing is better): you're in control
            releaseControl();
            return;
        }

        f->committed = *best;
        f->commitPos = 0;
        g_botActive = true;
        f->usedThisAttempt = true;
        setGameHeld(f->committed[f->commitPos++]);
    }

    // ---- hooks --------------------------------------------------------------

    void postUpdate(float dt) {
        if (g_simulating) return; // skip UI updates during simulation
        PlayLayer::postUpdate(dt);
    }

    void destroyPlayer(PlayerObject* player, GameObject* object) {
        if (g_simulating) {
            // GD's level-start noclip check uses this spike; ignore it in sims.
            if (object != m_anticheatSpike) g_simDied = true;
            return;
        }

        if (object != m_anticheatSpike && m_fields->usedThisAttempt && settingBool("safe-mode")) {
            m_isTestMode = true; // don't save progress from an assisted attempt
        }
        PlayLayer::destroyPlayer(player, object);
    }

    void levelComplete() {
        if (g_simulating) {
            g_simFinished = true;
            return;
        }
        if (m_fields->usedThisAttempt && settingBool("safe-mode")) {
            m_isTestMode = true; // completion won't be saved
        }
        PlayLayer::levelComplete();
    }

    void resetLevel() {
        auto f = m_fields.self();
        f->committed.clear();
        f->commitPos = 0;
        f->frameCounter = 0;
        f->usedThisAttempt = false;
        f->rewindChecked = false;
        g_botActive = false;
        m_isTestMode = f->originalTestMode;
        clearPath();
        PlayLayer::resetLevel();
        g_gameHeld = g_userHolding;
    }

    void onQuit() {
        g_botActive = false;
        g_simulating = false;
        PlayLayer::onQuit();
    }
};

// ---- GJBaseGameLayer: run the path finder before each real step, and track
//      your real button presses -----------------------------------------------

class $modify(BufferBaseLayer, GJBaseGameLayer) {
    void update(float dt) {
        if (!g_simulating) {
            auto pl = PlayLayer::get();
            if (pl && static_cast<GJBaseGameLayer*>(pl) == this) {
                static_cast<BufferPlayLayer*>(pl)->runPathfinder(dt);
            }
        }
        GJBaseGameLayer::update(dt);
    }

    void handleButton(bool down, int button, bool isPlayer1) {
        if (g_simulating || g_autoInput) {
            return GJBaseGameLayer::handleButton(down, button, isPlayer1);
        }
        if (button == 1 && isPlayer1) {
            g_userHolding = down;
            if (g_botActive) return; // bot has the button right now
            g_gameHeld = down;
        }
        GJBaseGameLayer::handleButton(down, button, isPlayer1);
    }
};
