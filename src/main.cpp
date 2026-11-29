#include <Geode/Geode.hpp>
#include <Geode/modify/PlayLayer.hpp>
#include <Geode/modify/GJBaseGameLayer.hpp>
#include <Geode/modify/PlayerObject.hpp>
#include <Geode/modify/HardStreak.hpp>
#include <Geode/modify/GameObject.hpp>

using namespace geode::prelude;

// =============================================================================
// Input Buffer + Path Finder (v3: ghost player)
//
// We never rewind or fast-forward the real game. Instead, we keep an invisible
// "ghost" copy of your icon. Once per frame we copy your icon's state into the
// ghost and run ONLY the ghost's physics ahead, against the level's solid
// blocks, spikes and slopes. We try a few input plans:
//   - "yours"   : keep doing whatever you're doing right now
//   - "tap"     : press now, release after a few frames
//   - "hold"    : hold the whole time
//   - "release" : let go the whole time
// Then we draw the paths and, if auto-click is on, take over the button only
// when your plan dies and another plan survives.
//
// Deaths are never cancelled, so there's no noclip.
// =============================================================================

static bool g_simulating = false;  // ghost simulation running
static bool g_simDied = false;     // ghost died during simulation
static bool g_autoInput = false;   // bot is sending an input right now
static bool g_botActive = false;   // bot controls the button
static bool g_userHolding = false; // what YOU are physically pressing
static bool g_gameHeld = false;    // what the game currently thinks is held

static PlayerObject* g_ghost1 = nullptr;
static PlayerObject* g_ghost2 = nullptr;

static float g_stepDt = 0.f;     // physics step size the game is using
static int g_stepCounter = 0;    // physics steps counted this frame
static int g_stepsPerFrame = 4;  // physics steps per frame (measured)

static bool isGhost(PlayerObject* p) {
    return p && (p == g_ghost1 || p == g_ghost2);
}

// ---- settings ---------------------------------------------------------------

static bool settingBool(char const* key) {
    return Mod::get()->getSettingValue<bool>(key);
}

static int settingInt(char const* key) {
    return static_cast<int>(Mod::get()->getSettingValue<int64_t>(key));
}

// ---- PlayLayer --------------------------------------------------------------

class $modify(BufferPlayLayer, PlayLayer) {
    struct Fields {
        CCDrawNode* pathNode = nullptr;
        std::vector<bool> committed; // bot's current plan (one entry per frame)
        size_t commitPos = 0;
        int frameCounter = 0;
        bool usedThisAttempt = false;
        bool originalTestMode = false;
    };

    PlayerObject* makeGhost() {
        auto ghost = PlayerObject::create(1, 1, this, this, true);
        if (!ghost) return nullptr;
        ghost->setPosition({0.f, 105.f});
        ghost->setVisible(false);
        m_objectLayer->addChild(ghost);
        return ghost;
    }

    bool init(GJGameLevel* level, bool dontCreateObjects) {
        if (!PlayLayer::init(level, dontCreateObjects)) return false;
        auto f = m_fields.self();
        f->originalTestMode = m_isTestMode;

        f->pathNode = CCDrawNode::create();
        m_objectLayer->addChild(f->pathNode, 9999);

        g_ghost1 = makeGhost();
        g_ghost2 = makeGhost();

        g_botActive = false;
        g_gameHeld = false;
        g_userHolding = false;
        g_stepDt = 0.f;
        g_stepCounter = 0;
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

    // ---- ghost simulation ---------------------------------------------------

    static void resetCollisionLog(PlayerObject* p) {
        if (p->m_collisionLogTop) p->m_collisionLogTop->removeAllObjects();
        if (p->m_collisionLogBottom) p->m_collisionLogBottom->removeAllObjects();
        if (p->m_collisionLogLeft) p->m_collisionLogLeft->removeAllObjects();
        if (p->m_collisionLogRight) p->m_collisionLogRight->removeAllObjects();
    }

    static void setupGhost(PlayerObject* ghost, PlayerObject* base, bool startHeld) {
        ghost->copyAttributes(base);
        ghost->m_gravityMod = base->m_gravityMod;
        ghost->m_isOnGround = base->m_isOnGround;
        ghost->setVisible(false);
        if (startHeld) ghost->pushButton(PlayerButton::Jump);
    }

    // plan has one entry per frame. Returns how many physics steps the ghost
    // survived (plan.size() * spf = survived the whole look-ahead).
    size_t simulatePlan(
        std::vector<bool> const& plan, int spf, bool startHeld, bool dual,
        std::vector<CCPoint>& path
    ) {
        setupGhost(g_ghost1, m_player1, startHeld);
        if (dual) setupGhost(g_ghost2, m_player2, startHeld);

        path.clear();
        path.push_back(g_ghost1->getPosition());
        g_simDied = false;

        bool held = startHeld;
        size_t steps = plan.size() * static_cast<size_t>(spf);

        for (size_t i = 0; i < steps; i++) {
            resetCollisionLog(g_ghost1);
            this->checkCollisions(g_ghost1, g_stepDt, false);
            if (dual) {
                resetCollisionLog(g_ghost2);
                this->checkCollisions(g_ghost2, g_stepDt, false);
            }
            if (g_simDied) return i;

            bool want = plan[i / static_cast<size_t>(spf)];
            if (want != held) {
                if (want) {
                    g_ghost1->pushButton(PlayerButton::Jump);
                    if (dual) g_ghost2->pushButton(PlayerButton::Jump);
                } else {
                    g_ghost1->releaseButton(PlayerButton::Jump);
                    if (dual) g_ghost2->releaseButton(PlayerButton::Jump);
                }
                held = want;
            }

            g_ghost1->update(g_stepDt);
            if (dual) g_ghost2->update(g_stepDt);
            path.push_back(g_ghost1->getPosition());
        }
        return steps;
    }

    void drawPath(std::vector<CCPoint> const& path, ccColor4F color, bool deathMark) {
        auto node = m_fields->pathNode;
        if (!node || path.size() < 2) return;
        for (size_t i = 1; i < path.size(); i++) {
            node->drawSegment(path[i - 1], path[i], 1.f, color);
        }
        if (deathMark) {
            node->drawDot(path.back(), 5.f, ccColor4F{1.f, 0.1f, 0.1f, 1.f});
        }
    }

    void drawPressPoints(
        std::vector<CCPoint> const& path, std::vector<bool> const& plan, int spf, bool startHeld
    ) {
        auto node = m_fields->pathNode;
        if (!node) return;
        bool prev = startHeld;
        for (size_t frame = 0; frame < plan.size(); frame++) {
            size_t step = frame * static_cast<size_t>(spf);
            if (step >= path.size()) break;
            if (plan[frame] && !prev) {
                node->drawDot(path[step], 4.f, ccColor4F{1.f, 0.9f, 0.1f, 1.f});
            }
            prev = plan[frame];
        }
    }

    // ---- main path finder (runs once per frame, after physics) ---------------

    void runPathfinder() {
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
        if (!g_ghost1 || !m_player1 || m_player1->m_isDead || m_isPlatformer ||
            m_hasCompletedLevel || m_levelEndAnimationStarted ||
            (m_levelSettings && m_levelSettings->m_twoPlayerMode) ||
            g_stepDt <= 0.f) {
            releaseControl();
            clearPath();
            return;
        }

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

        int spf = std::clamp(g_stepsPerFrame, 1, 16);
        size_t horizon = static_cast<size_t>(std::max(1, settingInt("lookahead")));
        size_t tapLen = static_cast<size_t>(std::max(1, settingInt("tap-length")));
        size_t horizonSteps = horizon * static_cast<size_t>(spf);
        bool dual = m_gameState.m_isDualMode && g_ghost2 && m_player2;

        // ---- candidate plans (one entry per frame) ----
        std::vector<bool> yours(horizon, g_userHolding);

        std::vector<bool> current;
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

        bool startHeld = g_gameHeld;

        // ---- simulate ----
        g_simulating = true;

        std::vector<CCPoint> yoursPath, bestPath, tmpPath;
        size_t yoursSurvive = simulatePlan(yours, spf, startHeld, dual, yoursPath);
        bool yoursOk = yoursSurvive >= horizonSteps;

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
                size_t s = simulatePlan(*opt, spf, startHeld, dual, tmpPath);
                if (!best || s > bestSurvive) {
                    best = opt;
                    bestSurvive = s;
                    bestPath = tmpPath;
                }
                if (s >= horizonSteps) break; // found a safe plan
            }
        }

        g_simulating = false;
        g_simDied = false;
        g_ghost1->setVisible(false);
        if (g_ghost2) g_ghost2->setVisible(false);

        // ---- draw ----
        clearPath();
        if (showPath) {
            drawPath(
                yoursPath,
                yoursOk ? ccColor4F{0.2f, 1.f, 0.3f, 0.9f} : ccColor4F{1.f, 0.25f, 0.25f, 0.9f},
                !yoursOk
            );
            if (best) {
                bool bestOk = bestSurvive >= horizonSteps;
                drawPath(bestPath, ccColor4F{0.2f, 0.7f, 1.f, 0.9f}, !bestOk);
                drawPressPoints(bestPath, *best, spf, startHeld);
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
            releaseControl(); // your input is safe (or nothing is better)
            return;
        }

        f->committed = *best;
        f->commitPos = 0;
        g_botActive = true;
        f->usedThisAttempt = true;
        setGameHeld(f->committed[f->commitPos++]);
    }

    // ---- PlayLayer hooks ----------------------------------------------------

    void destroyPlayer(PlayerObject* player, GameObject* object) {
        if (g_simulating) {
            // only ghosts collide during a simulation; GD's level-start
            // noclip check uses m_anticheatSpike, which we ignore
            if (isGhost(player) && object != m_anticheatSpike) g_simDied = true;
            return;
        }
        if (isGhost(player)) return;

        if (object != m_anticheatSpike && m_fields->usedThisAttempt && settingBool("safe-mode")) {
            m_isTestMode = true; // don't save progress from an assisted attempt
        }
        PlayLayer::destroyPlayer(player, object);
    }

    void playEndAnimationToPos(CCPoint pos) {
        if (g_simulating) return;
        PlayLayer::playEndAnimationToPos(pos);
    }

    void levelComplete() {
        if (g_simulating) return;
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
        g_botActive = false;
        m_isTestMode = f->originalTestMode;
        clearPath();
        PlayLayer::resetLevel();
        g_gameHeld = g_userHolding;
    }

    void onQuit() {
        g_ghost1 = nullptr;
        g_ghost2 = nullptr;
        g_botActive = false;
        g_simulating = false;
        PlayLayer::onQuit();
    }
};

// ---- GJBaseGameLayer --------------------------------------------------------

class $modify(BufferBaseLayer, GJBaseGameLayer) {
    // runs once per frame, after physics: plan the next frame's input
    void updateCamera(float dt) {
        if (!g_simulating) {
            auto pl = PlayLayer::get();
            if (pl && static_cast<GJBaseGameLayer*>(pl) == this) {
                if (g_stepCounter > 0) g_stepsPerFrame = g_stepCounter;
                g_stepCounter = 0;
                static_cast<BufferPlayLayer*>(pl)->runPathfinder();
            }
        }
        GJBaseGameLayer::updateCamera(dt);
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

    // During a simulation the ghost only collides with solids, hazards and
    // slopes, so it can't trigger orbs, pads, portals, coins or triggers.
    void collisionCheckObjects(
        PlayerObject* player, std::vector<GameObject*>* objects, int objectCount, float dt
    ) {
        if (g_simulating && objects) {
            std::vector<GameObject*> filtered;
            filtered.reserve(static_cast<size_t>(std::max(0, objectCount)));
            for (int i = 0; i < objectCount && i < static_cast<int>(objects->size()); i++) {
                auto obj = objects->at(static_cast<size_t>(i));
                if (!obj) continue;
                auto type = obj->m_objectType;
                if (type == GameObjectType::Solid || type == GameObjectType::Hazard ||
                    type == GameObjectType::AnimatedHazard || type == GameObjectType::Slope) {
                    filtered.push_back(obj);
                }
            }
            GJBaseGameLayer::collisionCheckObjects(
                player, &filtered, static_cast<int>(filtered.size()), dt
            );
            return;
        }
        GJBaseGameLayer::collisionCheckObjects(player, objects, objectCount, dt);
    }

    bool canBeActivatedByPlayer(PlayerObject* player, EffectGameObject* object) {
        if (g_simulating) return false;
        return GJBaseGameLayer::canBeActivatedByPlayer(player, object);
    }

    void playerTouchedRing(PlayerObject* player, RingObject* ring) {
        if (g_simulating) return;
        GJBaseGameLayer::playerTouchedRing(player, ring);
    }

    void flipGravity(PlayerObject* player, bool flip, bool noEffects) {
        if (g_simulating) return;
        GJBaseGameLayer::flipGravity(player, flip, noEffects);
    }
};

// ---- PlayerObject -----------------------------------------------------------

class $modify(BufferPlayerObject, PlayerObject) {
    void update(float dt) {
        PlayerObject::update(dt);
        if (g_simulating) return;
        auto pl = PlayLayer::get();
        if (pl && this == pl->m_player1) {
            g_stepDt = dt;   // copy the real physics step size
            g_stepCounter++; // count steps per frame
        }
    }

    void ringJump(RingObject* ring, bool skipCheck) {
        if (g_simulating) return;
        PlayerObject::ringJump(ring, skipCheck);
    }

    void incrementJumps() {
        if (g_simulating) return;
        PlayerObject::incrementJumps();
    }

    void playSpiderDashEffect(CCPoint from, CCPoint to) {
        if (g_simulating) return;
        PlayerObject::playSpiderDashEffect(from, to);
    }
};

// ---- no visual effects from the ghost ---------------------------------------

class $modify(BufferHardStreak, HardStreak) {
    void addPoint(CCPoint point) {
        if (g_simulating) return;
        HardStreak::addPoint(point);
    }
};

class $modify(BufferGameObject, GameObject) {
    void playShineEffect() {
        if (g_simulating) return;
        GameObject::playShineEffect();
    }
};
