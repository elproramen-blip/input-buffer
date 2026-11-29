#include <Geode/Geode.hpp>
#include <Geode/modify/PlayLayer.hpp>
#include <Geode/modify/GJBaseGameLayer.hpp>
#include <Geode/modify/PlayerObject.hpp>
#include <Geode/modify/HardStreak.hpp>
#include <Geode/modify/GameObject.hpp>
#include <Geode/modify/PauseLayer.hpp>
#include <Geode/ui/GeodeUI.hpp>
#include <Geode/ui/Notification.hpp>

using namespace geode::prelude;

// =============================================================================
// Input Buffer v4: path finder + smart auto-click
//
// An invisible "ghost" copy of your icon is simulated ahead every frame (the
// real level is never touched). The ghost only collides with blocks, spikes
// and slopes. If it reaches an orb, pad or portal, the prediction stops there
// and is marked "unknown" instead of guessing.
//
// Auto-click: if your current input dies, it checks whether a click a few
// frames from now would still save you. If yes, it waits. If not, it clicks
// now. That makes it click a couple of frames before the last possible moment
// instead of too early.
// =============================================================================

static bool g_simulating = false;        // ghost simulation running
static bool g_simDied = false;           // ghost died in the simulation
static bool g_simTouchedSpecial = false; // ghost reached an orb/pad/portal
static bool g_autoInput = false;         // bot is sending an input right now
static bool g_botActive = false;         // bot controls the button
static bool g_userHolding = false;       // what YOU are physically pressing
static bool g_gameHeld = false;          // what the game currently thinks is held

static PlayerObject* g_ghost1 = nullptr;
static PlayerObject* g_ghost2 = nullptr;

static float g_stepDt = 0.f;    // physics step size the game is using
static int g_stepCounter = 0;   // physics steps counted this frame
static int g_stepsPerFrame = 4; // physics steps per frame (measured)

static constexpr size_t HOLD_REST = 100000; // "keep holding until the end"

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

static float settingFloat(char const* key) {
    return static_cast<float>(Mod::get()->getSettingValue<double>(key));
}

static ccColor4F settingColor(char const* key) {
    auto c = Mod::get()->getSettingValue<ccColor4B>(key);
    return ccColor4F{c.r / 255.f, c.g / 255.f, c.b / 255.f, c.a / 255.f};
}

// ---- object types -----------------------------------------------------------

// what the ghost is allowed to collide with
static bool isCollisionType(GameObjectType t) {
    return t == GameObjectType::Solid || t == GameObjectType::Hazard ||
           t == GameObjectType::AnimatedHazard || t == GameObjectType::Slope;
}

// things that change your movement that the ghost can't predict
static bool isSpecialType(GameObjectType t) {
    switch (t) {
        case GameObjectType::InverseGravityPortal:
        case GameObjectType::NormalGravityPortal:
        case GameObjectType::ShipPortal:
        case GameObjectType::CubePortal:
        case GameObjectType::YellowJumpPad:
        case GameObjectType::PinkJumpPad:
        case GameObjectType::GravityPad:
        case GameObjectType::YellowJumpRing:
        case GameObjectType::PinkJumpRing:
        case GameObjectType::GravityRing:
        case GameObjectType::BallPortal:
        case GameObjectType::RegularSizePortal:
        case GameObjectType::MiniSizePortal:
        case GameObjectType::UfoPortal:
        case GameObjectType::Modifier:
        case GameObjectType::Breakable:
        case GameObjectType::DualPortal:
        case GameObjectType::SoloPortal:
        case GameObjectType::WavePortal:
        case GameObjectType::RobotPortal:
        case GameObjectType::TeleportPortal:
        case GameObjectType::GreenRing:
        case GameObjectType::DropRing:
        case GameObjectType::SpiderPortal:
        case GameObjectType::RedJumpPad:
        case GameObjectType::RedJumpRing:
        case GameObjectType::CustomRing:
        case GameObjectType::DashRing:
        case GameObjectType::GravityDashRing:
        case GameObjectType::Special:
        case GameObjectType::SwingPortal:
        case GameObjectType::GravityTogglePortal:
        case GameObjectType::SpiderOrb:
        case GameObjectType::SpiderPad:
        case GameObjectType::TeleportOrb:
            return true;
        default:
            return false;
    }
}

// ---- simulation results -----------------------------------------------------

struct SimResult {
    size_t steps = 0;       // physics steps simulated before stopping
    bool died = false;      // ghost died
    bool uncertain = false; // stopped at an orb/pad/portal (unknown after that)
    CCRect endRect;         // ghost hitbox where it stopped
};

// plan: one entry per frame (true = button held)
static std::vector<bool> makePlan(size_t frames, bool base, size_t start, size_t length) {
    std::vector<bool> plan(frames, base);
    size_t end = length >= HOLD_REST ? frames : std::min(frames, start + length);
    for (size_t i = start; i < end; i++) plan[i] = !base;
    return plan;
}

// ---- PlayLayer --------------------------------------------------------------

class $modify(BufferPlayLayer, PlayLayer) {
    struct Fields {
        CCDrawNode* pathNode = nullptr;
        CCLayer* ghostLayer = nullptr; // hidden layer holding the ghosts + their effects
        CCLabelBMFont* statusLabel = nullptr;
        std::string lastStatus;
        std::vector<bool> committed; // bot's current plan (one entry per frame)
        size_t commitPos = 0;
        int frameCounter = 0;
        int assists = 0;
        int instantDeaths = 0; // frames in a row where the ghost died instantly
        int lastForm = -1;     // your size/mode last frame
        bool usedThisAttempt = false;
        bool originalTestMode = false;
    };

    // ---- ghosts -------------------------------------------------------------

    PlayerObject* makeGhost(CCLayer* layer) {
        auto ghost = PlayerObject::create(1, 1, this, layer, true);
        if (!ghost) return nullptr;
        ghost->setPosition({0.f, 105.f});
        ghost->setVisible(false);
        layer->addChild(ghost);
        return ghost;
    }

    // Throws away the old ghosts (and every trail/particle they made) and
    // creates fresh ones on a new hidden layer.
    void rebuildGhosts() {
        auto f = m_fields.self();
        if (f->ghostLayer) f->ghostLayer->removeFromParentAndCleanup(true);
        g_ghost1 = nullptr;
        g_ghost2 = nullptr;

        f->ghostLayer = CCLayer::create();
        f->ghostLayer->setVisible(false);
        m_objectLayer->addChild(f->ghostLayer, -1);

        g_ghost1 = makeGhost(f->ghostLayer);
        g_ghost2 = makeGhost(f->ghostLayer);
    }

    // a number describing your size + game mode, to notice changes
    static int formOf(PlayerObject* p) {
        int form = p->m_vehicleSize < 1.f ? 1 : 0;
        if (p->m_isShip) form |= 2;
        if (p->m_isBall) form |= 4;
        if (p->m_isBird) form |= 8;
        if (p->m_isDart) form |= 16;
        if (p->m_isRobot) form |= 32;
        if (p->m_isSpider) form |= 64;
        if (p->m_isSwing) form |= 128;
        return form;
    }

    bool init(GJGameLevel* level, bool dontCreateObjects) {
        if (!PlayLayer::init(level, dontCreateObjects)) return false;
        auto f = m_fields.self();
        f->originalTestMode = m_isTestMode;

        f->pathNode = CCDrawNode::create();
        m_objectLayer->addChild(f->pathNode, 9999);

        auto winSize = CCDirector::get()->getWinSize();
        f->statusLabel = CCLabelBMFont::create("", "chatFont.fnt");
        f->statusLabel->setAnchorPoint({0.f, 1.f});
        f->statusLabel->setScale(0.55f);
        f->statusLabel->setPosition({6.f, winSize.height - 4.f});
        f->statusLabel->setOpacity(190);
        if (m_uiLayer) m_uiLayer->addChild(f->statusLabel, 100);
        else this->addChild(f->statusLabel, 100);

        rebuildGhosts();
        f->lastForm = formOf(m_player1);

        g_botActive = false;
        g_gameHeld = false;
        g_userHolding = false;
        g_stepDt = 0.f;
        g_stepCounter = 0;
        return true;
    }

    // ---- bot control --------------------------------------------------------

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

    // ---- status line --------------------------------------------------------

    void updateStatus(char const* note) {
        auto f = m_fields.self();
        if (!f->statusLabel) return;
        if (!settingBool("show-status")) {
            f->statusLabel->setVisible(false);
            return;
        }
        f->statusLabel->setVisible(true);

        std::string text;
        if (!settingBool("enabled")) {
            text = "Input Buffer: off";
        } else {
            text = fmt::format(
                "Path {}  |  Auto {}  |  Assists {}{}{}",
                settingBool("show-path") ? "ON" : "off",
                settingBool("auto-click") ? "ON" : "off",
                f->assists,
                note ? "  |  " : "",
                note ? note : ""
            );
        }
        if (text != f->lastStatus) {
            f->statusLabel->setString(text.c_str());
            f->lastStatus = text;
        }
        f->statusLabel->setColor(g_botActive ? ccColor3B{90, 200, 255} : ccColor3B{255, 255, 255});
    }

    // ---- ghost simulation ---------------------------------------------------

    static void resetCollisionLog(PlayerObject* p) {
        if (p->m_collisionLogTop) p->m_collisionLogTop->removeAllObjects();
        if (p->m_collisionLogBottom) p->m_collisionLogBottom->removeAllObjects();
        if (p->m_collisionLogLeft) p->m_collisionLogLeft->removeAllObjects();
        if (p->m_collisionLogRight) p->m_collisionLogRight->removeAllObjects();
    }

    static void setupGhost(PlayerObject* ghost, PlayerObject* base, bool startHeld) {
        // match size first (this is what broke after mini -> big)
        bool baseMini = base->m_vehicleSize < 1.f;
        bool ghostMini = ghost->m_vehicleSize < 1.f;
        if (baseMini != ghostMini) ghost->togglePlayerScale(baseMini, true);

        ghost->copyAttributes(base);
        ghost->m_gravityMod = base->m_gravityMod;
        ghost->m_isOnGround = base->m_isOnGround;
        ghost->m_vehicleSize = base->m_vehicleSize;
        ghost->setPosition(base->getPosition());
        ghost->m_yVelocity = base->m_yVelocity;
        ghost->setVisible(false);
        if (startHeld) ghost->pushButton(PlayerButton::Jump);
    }

    SimResult simulatePlan(
        std::vector<bool> const& plan, int spf, bool startHeld, bool dual,
        std::vector<CCPoint>& path
    ) {
        SimResult r;
        setupGhost(g_ghost1, m_player1, startHeld);
        if (dual) setupGhost(g_ghost2, m_player2, startHeld);

        path.clear();
        path.push_back(g_ghost1->getPosition());
        g_simDied = false;
        g_simTouchedSpecial = false;

        bool held = startHeld;
        size_t total = plan.size() * static_cast<size_t>(spf);
        r.steps = total;

        for (size_t i = 0; i < total; i++) {
            resetCollisionLog(g_ghost1);
            this->checkCollisions(g_ghost1, g_stepDt, false);
            if (dual) {
                resetCollisionLog(g_ghost2);
                this->checkCollisions(g_ghost2, g_stepDt, false);
            }
            if (g_simDied) {
                r.steps = i;
                r.died = true;
                break;
            }
            if (g_simTouchedSpecial) {
                r.steps = i;
                r.uncertain = true;
                break;
            }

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

        r.endRect = g_ghost1->getObjectRect();
        return r;
    }

    // ---- drawing ------------------------------------------------------------

    void drawLine(std::vector<CCPoint> const& path, ccColor4F color, float width) {
        auto node = m_fields->pathNode;
        if (!node) return;
        for (size_t i = 1; i < path.size(); i++) {
            node->drawSegment(path[i - 1], path[i], width, color);
        }
    }

    void drawBox(CCRect const& rect, ccColor4F color) {
        auto node = m_fields->pathNode;
        if (!node || !settingBool("show-hitbox")) return;
        CCPoint verts[4] = {
            {rect.getMinX(), rect.getMinY()},
            {rect.getMinX(), rect.getMaxY()},
            {rect.getMaxX(), rect.getMaxY()},
            {rect.getMaxX(), rect.getMinY()},
        };
        node->drawPolygon(verts, 4, ccColor4F{0.f, 0.f, 0.f, 0.f}, 0.6f, color);
    }

    void drawResult(std::vector<CCPoint> const& path, SimResult const& r, ccColor4F color, float width) {
        auto node = m_fields->pathNode;
        if (!node || path.empty()) return;
        drawLine(path, color, width);
        if (r.died) {
            auto death = settingColor("color-death");
            node->drawDot(path.back(), 3.5f + width, death);
            drawBox(r.endRect, death);
        } else if (r.uncertain) {
            node->drawDot(path.back(), 2.5f + width, settingColor("color-unknown"));
        } else {
            drawBox(r.endRect, color);
        }
    }

    void drawPressPoints(
        std::vector<CCPoint> const& path, std::vector<bool> const& plan, int spf, bool startHeld, float width
    ) {
        auto node = m_fields->pathNode;
        if (!node) return;
        auto color = settingColor("color-click");
        bool prev = startHeld;
        for (size_t frame = 0; frame < plan.size(); frame++) {
            size_t step = frame * static_cast<size_t>(spf);
            if (step >= path.size()) break;
            if (plan[frame] && !prev) node->drawDot(path[step], 2.5f + width, color);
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
            updateStatus(nullptr);
            return;
        }

        if (!m_player1 || m_player1->m_isDead || m_hasCompletedLevel || m_levelEndAnimationStarted) {
            releaseControl();
            clearPath();
            updateStatus(nullptr);
            return;
        }
        if (m_isPlatformer || (m_levelSettings && m_levelSettings->m_twoPlayerMode)) {
            releaseControl();
            clearPath();
            updateStatus("not supported here");
            return;
        }
        if (g_stepDt <= 0.f) {
            updateStatus(nullptr);
            return;
        }

        // fresh ghosts when your size/mode changes, or if the ghost seems broken
        int form = formOf(m_player1);
        if (form != f->lastForm || f->instantDeaths >= 3 || !g_ghost1 || !g_ghost2) {
            rebuildGhosts();
            f->lastForm = form;
            f->instantDeaths = 0;
        }
        if (!g_ghost1) {
            updateStatus("ghost error");
            return;
        }

        int checkEvery = std::max(1, settingInt("check-every"));
        f->frameCounter++;

        // Between checks, just keep following the bot's plan.
        if (f->frameCounter % checkEvery != 0) {
            if (!f->committed.empty()) {
                if (f->commitPos < f->committed.size()) setGameHeld(f->committed[f->commitPos++]);
                else releaseControl();
            }
            return;
        }

        int spf = std::clamp(g_stepsPerFrame, 1, 16);
        size_t horizon = static_cast<size_t>(std::max(4, settingInt("lookahead")));
        size_t margin = static_cast<size_t>(std::clamp(settingInt("click-margin"), 0, 10));
        bool dual = m_gameState.m_isDualMode && g_ghost2 && m_player2;
        bool base = g_userHolding;   // what you are doing
        bool startHeld = g_gameHeld; // what the game has right now

        static size_t const lengths[] = {1, 2, 3, 5, 8, 13, HOLD_REST};

        g_simulating = true;

        // 1) your path: keep doing what you're doing
        std::vector<bool> yours(horizon, base);
        std::vector<CCPoint> yoursPath, planPath, tmpPath;
        SimResult yr = simulatePlan(yours, spf, startHeld, dual, yoursPath);
        bool yoursSafe = !yr.died;

        if (yr.died && yr.steps == 0) f->instantDeaths++;
        else f->instantDeaths = 0;

        std::vector<bool> plan;   // plan to draw in blue
        SimResult planResult;
        bool havePlan = false;
        bool actNow = false;      // start a new bot plan this frame
        bool keepCommitted = false;

        if (!yoursSafe) {
            size_t deathFrame = yr.steps / static_cast<size_t>(spf);

            // 2) if the bot is already doing something, keep doing it if it works
            if (g_botActive && f->commitPos < f->committed.size()) {
                std::vector<bool> rest(f->committed.begin() + f->commitPos, f->committed.end());
                rest.resize(horizon, base);
                SimResult cr = simulatePlan(rest, spf, startHeld, dual, tmpPath);
                if (!cr.died) {
                    keepCommitted = true;
                    plan = rest;
                    planResult = cr;
                    planPath = tmpPath;
                    havePlan = true;
                }
            }

            // 3) can we still wait? (a click a few frames from now also works)
            bool canWait = false;
            if (!keepCommitted && margin + 1 < deathFrame) {
                for (size_t len : lengths) {
                    auto p = makePlan(horizon, base, margin + 1, len);
                    SimResult pr = simulatePlan(p, spf, startHeld, dual, tmpPath);
                    if (!pr.died) {
                        canWait = true;
                        plan = p;
                        planResult = pr;
                        planPath = tmpPath;
                        havePlan = true;
                        break;
                    }
                }
            }

            // 4) otherwise, click now if that saves you
            if (!keepCommitted && !canWait) {
                std::vector<bool> best;
                SimResult bestResult;
                std::vector<CCPoint> bestPath;
                bool haveBest = false;
                for (size_t len : lengths) {
                    auto p = makePlan(horizon, base, 0, len);
                    SimResult pr = simulatePlan(p, spf, startHeld, dual, tmpPath);
                    if (!haveBest || (!pr.died && bestResult.died) ||
                        (pr.died && bestResult.died && pr.steps > bestResult.steps)) {
                        best = p;
                        bestResult = pr;
                        bestPath = tmpPath;
                        haveBest = true;
                    }
                    if (!pr.died) break;
                }
                if (haveBest) {
                    plan = best;
                    planResult = bestResult;
                    planPath = bestPath;
                    havePlan = true;
                    // act if it saves you, or as a last resort right before dying
                    bool lastResort = bestResult.steps > yr.steps && deathFrame <= margin + 1;
                    actNow = !bestResult.died || lastResort;
                }
            }
        }

        g_simulating = false;
        g_simDied = false;
        g_simTouchedSpecial = false;
        g_ghost1->setVisible(false);
        if (g_ghost2) g_ghost2->setVisible(false);

        // ---- draw ----
        clearPath();
        if (showPath) {
            float width = std::clamp(settingFloat("line-width"), 0.2f, 5.f);
            drawResult(
                yoursPath, yr,
                yoursSafe ? settingColor("color-safe") : settingColor("color-death"),
                width
            );
            if (havePlan) {
                drawResult(planPath, planResult, settingColor("color-bot"), width);
                drawPressPoints(planPath, plan, spf, startHeld, width);
            }
            f->usedThisAttempt = true;
        }

        // ---- act ----
        if (!autoClick || yoursSafe) {
            releaseControl(); // your input is fine: you're in control
        } else if (keepCommitted) {
            setGameHeld(f->committed[f->commitPos++]);
        } else if (actNow) {
            if (!g_botActive) f->assists++;
            f->committed = plan;
            f->commitPos = 0;
            g_botActive = true;
            f->usedThisAttempt = true;
            setGameHeld(f->committed[f->commitPos++]);
        } else {
            releaseControl(); // waiting for the right moment
        }

        updateStatus(g_botActive ? "clicking" : nullptr);
    }

    // ---- PlayLayer hooks ----------------------------------------------------

    void destroyPlayer(PlayerObject* player, GameObject* object) {
        if (g_simulating) {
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
        f->assists = 0;
        f->instantDeaths = 0;
        f->lastForm = -1; // rebuild ghosts on the first frame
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

    // During a simulation the ghost only collides with blocks, spikes and
    // slopes. Touching an orb/pad/portal ends the prediction ("unknown").
    void collisionCheckObjects(
        PlayerObject* player, std::vector<GameObject*>* objects, int objectCount, float dt
    ) {
        if (g_simulating && objects) {
            std::vector<GameObject*> filtered;
            filtered.reserve(static_cast<size_t>(std::max(0, objectCount)));
            CCRect playerRect = player->getObjectRect();
            int count = std::min(objectCount, static_cast<int>(objects->size()));
            for (int i = 0; i < count; i++) {
                auto obj = objects->at(static_cast<size_t>(i));
                if (!obj) continue;
                auto type = obj->m_objectType;
                if (isCollisionType(type)) {
                    filtered.push_back(obj);
                } else if (!g_simTouchedSpecial && isSpecialType(type) &&
                           obj->getObjectRect().intersectsRect(playerRect)) {
                    g_simTouchedSpecial = true;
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

// ---- pause menu: settings button --------------------------------------------

class $modify(BufferPauseLayer, PauseLayer) {
    void customSetup() {
        PauseLayer::customSetup();

        auto sprite = CCSprite::createWithSpriteFrameName("GJ_optionsBtn_001.png");
        if (!sprite) return;
        sprite->setScale(0.55f);

        auto button = CCMenuItemSpriteExtra::create(
            sprite, this, menu_selector(BufferPauseLayer::onInputBufferSettings)
        );
        button->setID("settings-button"_spr);

        auto menu = CCMenu::create();
        menu->setID("menu"_spr);
        menu->addChild(button);
        menu->setPosition({32.f, 34.f});
        this->addChild(menu, 20);

        auto label = CCLabelBMFont::create("Input Buffer", "bigFont.fnt");
        label->setScale(0.28f);
        label->setPosition({32.f, 10.f});
        label->setOpacity(200);
        this->addChild(label, 20);
    }

    void onInputBufferSettings(CCObject*) {
        geode::openSettingsPopup(Mod::get());
    }
};

// ---- keybinds: toggle while playing -----------------------------------------

static void toggleSetting(char const* key, char const* name) {
    bool value = !Mod::get()->getSettingValue<bool>(key);
    Mod::get()->setSettingValue<bool>(key, value);
    Notification::create(
        fmt::format("Input Buffer: {} {}", name, value ? "ON" : "OFF"),
        value ? NotificationIcon::Success : NotificationIcon::Warning
    )->show();
}

$on_mod(Loaded) {
    listenForKeybindSettingPresses(
        "key-toggle-path",
        [](Keybind const&, bool down, bool repeat, double) -> bool {
            if (down && !repeat) toggleSetting("show-path", "path");
            return false;
        }
    );
    listenForKeybindSettingPresses(
        "key-toggle-auto",
        [](Keybind const&, bool down, bool repeat, double) -> bool {
            if (down && !repeat) toggleSetting("auto-click", "auto click");
            return false;
        }
    );
}
