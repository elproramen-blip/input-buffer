#include <Geode/Geode.hpp>
#include <Geode/modify/PlayLayer.hpp>
#include <Geode/modify/GJBaseGameLayer.hpp>
#include <Geode/modify/PlayerObject.hpp>
#include <Geode/modify/HardStreak.hpp>
#include <Geode/modify/GameObject.hpp>
#include <Geode/modify/EnhancedGameObject.hpp>
#include <Geode/modify/EffectGameObject.hpp>
#include <Geode/modify/RingObject.hpp>
#include <Geode/modify/PauseLayer.hpp>
#include <Geode/ui/GeodeUI.hpp>
#include <Geode/ui/Notification.hpp>
#include <cmath>
#include <map>
#include <unordered_map>
#include <unordered_set>

using namespace geode::prelude;

// =============================================================================
// Input Buffer v5.1: path finder + jump path + smart auto-click
//
// An invisible "ghost" copy of your icon is simulated ahead every frame. The
// ghost goes through GD's own code for blocks, spikes, slopes, orbs, pads,
// portals, speed changers and special blocks (D/J/S/H), so its physics match
// the real game. Anything the ghost touches is put back exactly as it was
// after every prediction, and visual effects / triggers are blocked while
// predicting, so the real level is never changed.
//
// Moving blocks and spikes near your path are tracked; the ghost sees them
// where they will be (based on how they are moving right now).
//
// The jump path (dashed line) shows where you'd go if you clicked right now
// (or let go, if you're already holding), with a marker where you'd land.
//
// Dual/solo portals and breakable blocks are not predicted ("unknown").
//
// The isolation approach (which hooks to guard, saving/restoring touched
// orbs and pads, holding-to-activate orbs) is adapted from EarlyBuffer:
//   https://github.com/ToldByNun/earlybuffering-gd
//   Copyright (c) 2026 Audesign, MIT License (see THIRD_PARTY_NOTICES.md)
// =============================================================================

// ---- global state ------------------------------------------------------------

static bool g_simulating = false;    // a ghost prediction is running
static bool g_simDied = false;       // the ghost died in this prediction
static bool g_simUnknown = false;    // the ghost hit something we can't predict
static bool g_applyingRing = false;  // inside our own orb jump
static bool g_autoInput = false;     // bot is sending an input right now
static bool g_botActive = false;     // bot controls the button
static bool g_userHolding = false;   // what YOU are physically pressing
static bool g_gameHeld = false;      // what the game currently thinks is held
static bool g_predictSpecials = true; // orbs/pads/portals on
static bool g_trackMovers = true;     // moving objects on

static PlayerObject* g_ghost1 = nullptr;
static PlayerObject* g_ghost2 = nullptr;

static float g_stepDt = 0.f;    // physics step size the game is using
static int g_stepCounter = 0;   // physics steps counted this frame
static int g_stepsPerFrame = 4; // physics steps per frame (measured)
static int g_tick = 0;          // real physics steps so far

static constexpr size_t HOLD_REST = 100000; // "keep holding until the end"

static bool isGhost(PlayerObject* p) {
    return p && (p == g_ghost1 || p == g_ghost2);
}

static bool isGhostObject(GameObject* o) {
    return o && (o == static_cast<GameObject*>(g_ghost1) || o == static_cast<GameObject*>(g_ghost2));
}

// ---- settings -----------------------------------------------------------------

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

static std::string settingString(char const* key) {
    return Mod::get()->getSettingValue<std::string>(key);
}

// ---- objects the ghost touched: saved and put back after every prediction ------

struct SavedObject {
    EnhancedGameObject* obj = nullptr;
    bool activated = false;
    bool p1 = false;
    bool p2 = false;
    bool poweredOn = false;
    int state = 0;
    bool isActivated = false;
    bool egoVisible = false;
    GLubyte opacity = 255;
    bool nodeVisible = true;
    bool isRing = false;
    bool claimTouch = false;
};

static std::vector<SavedObject> g_saved;
static std::map<std::pair<int, int>, int> g_savedActivatedIDs;

static void noteActivated(GameObject* gameObject) {
    if (!g_simulating || !gameObject) return;
    auto obj = typeinfo_cast<EnhancedGameObject*>(gameObject);
    if (!obj) return;
    for (auto const& s : g_saved) {
        if (s.obj == obj) return;
    }
    SavedObject s;
    s.obj = obj;
    s.activated = obj->m_activated;
    s.p1 = obj->m_activatedByPlayer1;
    s.p2 = obj->m_activatedByPlayer2;
    s.poweredOn = obj->m_poweredOn;
    s.state = obj->m_state;
    s.isActivated = obj->m_isActivated;
    s.egoVisible = obj->m_visible;
    s.opacity = obj->getOpacity();
    s.nodeVisible = obj->isVisible();
    if (auto ring = typeinfo_cast<RingObject*>(obj)) {
        s.isRing = true;
        s.claimTouch = ring->m_claimTouch;
    }
    g_saved.push_back(s);
}

static void restoreSavedObjects(GJBaseGameLayer* layer) {
    for (auto const& s : g_saved) {
        if (!s.obj) continue;
        s.obj->m_activated = s.activated;
        s.obj->m_activatedByPlayer1 = s.p1;
        s.obj->m_activatedByPlayer2 = s.p2;
        s.obj->m_poweredOn = s.poweredOn;
        s.obj->m_state = s.state;
        s.obj->m_isActivated = s.isActivated;
        s.obj->m_visible = s.egoVisible;
        s.obj->setOpacity(s.opacity);
        s.obj->setVisible(s.nodeVisible);
        if (s.isRing) {
            if (auto ring = typeinfo_cast<RingObject*>(s.obj)) ring->m_claimTouch = s.claimTouch;
        }
    }
    g_saved.clear();
    if (layer) layer->m_gameState.m_activatedObjectIDs = g_savedActivatedIDs;
}

// ---- moving objects -------------------------------------------------------------

struct Mover {
    float lastX = 0.f;
    float lastY = 0.f;
    float lastRot = 0.f;
    int lastTick = -1;
    float vx = 0.f;
    float vy = 0.f;
    float vr = 0.f;
    int movedTick = -100000;
};

struct ActiveMover {
    GameObject* obj = nullptr;
    float x = 0.f;
    float y = 0.f;
    float rot = 0.f;
    float vx = 0.f;
    float vy = 0.f;
    float vr = 0.f;
};

static std::unordered_map<GameObject*, Mover> g_movers; // objects near your path
static std::vector<ActiveMover> g_active;               // the ones moving right now
static std::unordered_set<GameObject*> g_activeSet;
static bool g_moversApplied = false;    // movers are at predicted positions
static bool g_injectedThisCheck = false;
static std::vector<GameObject*> g_scratch;

static bool isMoverType(GameObjectType t) {
    return t == GameObjectType::Solid || t == GameObjectType::Hazard ||
           t == GameObjectType::AnimatedHazard || t == GameObjectType::Slope;
}

static void noteMoverCandidate(GameObject* obj) {
    if (g_movers.size() >= 6000) return;
    g_movers.try_emplace(obj);
}

static void markRectDirty(GameObject* obj) {
    obj->m_isObjectRectDirty = true;
    obj->m_isOrientedBoxDirty = true;
}

static void applyMoverPoses(int ticksAhead) {
    float k = static_cast<float>(ticksAhead);
    for (auto const& a : g_active) {
        a.obj->setPosition({a.x + a.vx * k, a.y + a.vy * k});
        if (a.vr != 0.f) a.obj->setRotation(a.rot + a.vr * k);
        markRectDirty(a.obj);
    }
    g_moversApplied = true;
}

static void restoreMoverPoses() {
    if (!g_moversApplied) return;
    for (auto const& a : g_active) {
        a.obj->setPosition({a.x, a.y});
        a.obj->setRotation(a.rot);
        markRectDirty(a.obj);
    }
    g_moversApplied = false;
}

// ---- what the ghost is allowed to touch -------------------------------------------

enum class SimAction { Include, Unknown, Skip };

static bool isSpeedPortal(int id) {
    return id == 200 || id == 201 || id == 202 || id == 203 || id == 1334;
}

static SimAction classify(GameObject* obj) {
    auto type = obj->m_objectType;
    if (type == GameObjectType::Solid || type == GameObjectType::Hazard ||
        type == GameObjectType::AnimatedHazard || type == GameObjectType::Slope) {
        return SimAction::Include;
    }
    if (isSpeedPortal(obj->m_objectID)) {
        return g_predictSpecials ? SimAction::Include : SimAction::Unknown;
    }
    switch (type) {
        // never predicted
        case GameObjectType::DualPortal:
        case GameObjectType::SoloPortal:
        case GameObjectType::Breakable:
            return SimAction::Unknown;

        // don't change physics
        case GameObjectType::InverseMirrorPortal:
        case GameObjectType::NormalMirrorPortal:
            return SimAction::Skip;

        // collision blocks / enter effects: let GD handle them (triggers are blocked)
        case GameObjectType::CollisionObject:
        case GameObjectType::EnterEffectObject:
            return g_predictSpecials ? SimAction::Include : SimAction::Skip;

        // orbs, pads, portals, special blocks
        case GameObjectType::InverseGravityPortal:
        case GameObjectType::NormalGravityPortal:
        case GameObjectType::GravityTogglePortal:
        case GameObjectType::RegularSizePortal:
        case GameObjectType::MiniSizePortal:
        case GameObjectType::ShipPortal:
        case GameObjectType::CubePortal:
        case GameObjectType::BallPortal:
        case GameObjectType::UfoPortal:
        case GameObjectType::WavePortal:
        case GameObjectType::RobotPortal:
        case GameObjectType::SpiderPortal:
        case GameObjectType::SwingPortal:
        case GameObjectType::TeleportPortal:
        case GameObjectType::YellowJumpPad:
        case GameObjectType::PinkJumpPad:
        case GameObjectType::RedJumpPad:
        case GameObjectType::GravityPad:
        case GameObjectType::SpiderPad:
        case GameObjectType::YellowJumpRing:
        case GameObjectType::PinkJumpRing:
        case GameObjectType::RedJumpRing:
        case GameObjectType::GravityRing:
        case GameObjectType::GreenRing:
        case GameObjectType::DropRing:
        case GameObjectType::DashRing:
        case GameObjectType::GravityDashRing:
        case GameObjectType::SpiderOrb:
        case GameObjectType::CustomRing:
        case GameObjectType::TeleportOrb:
        case GameObjectType::Modifier:
        case GameObjectType::Special:
            return g_predictSpecials ? SimAction::Include : SimAction::Unknown;

        default:
            return SimAction::Skip;
    }
}

// ---- orbs: one jump for the ghost, only while jump is held ------------------------

static bool isHoldingJump(PlayerObject* p) {
    auto it = p->m_holdingButtons.find(static_cast<int>(PlayerButton::Jump));
    return it != p->m_holdingButtons.end() && it->second;
}

static void applyRingJump(PlayerObject* ghost, RingObject* ring) {
    if (!ghost || !ring || !isGhost(ghost)) return;
    if (!isHoldingJump(ghost)) return; // real GD: orbs only fire while jump is held

    bool multi = ring->m_isMultiActivate || ring->canAllowMultiActivate();
    if (!multi && (ring->m_claimTouch || ring->m_activated)) return;
    if (!multi && ghost->m_touchedRings.count(ring->m_uniqueID)) return;

    noteActivated(ring);
    g_applyingRing = true;
    ghost->ringJump(ring, false);
    g_applyingRing = false;

    // claim it for the rest of this prediction (put back afterwards)
    if (!multi) {
        ring->m_claimTouch = true;
        ring->m_activated = true;
        ring->m_isActivated = true;
        if (ghost->m_isSecondPlayer) ring->m_activatedByPlayer2 = true;
        else ring->m_activatedByPlayer1 = true;
        ghost->m_touchedRings.insert(ring->m_uniqueID);
    }
    ghost->m_touchedRing = true;
    ghost->m_hasEverHitRing = true;
}

// ---- ghost visuals: never show anything ---------------------------------------------

static void muteParticles(CCParticleSystemQuad* ps, CCParticleSystemQuad* live) {
    if (!ps || ps == live) return;
    ps->setVisible(false);
    ps->stopSystem();
}

static void muteGhost(PlayerObject* ghost, PlayerObject* live) {
    if (!ghost) return;
    ghost->setVisible(false);
    ghost->m_playEffects = false;
    if (ghost->m_waveTrail && (!live || ghost->m_waveTrail != live->m_waveTrail)) {
        ghost->m_waveTrail->m_drawStreak = false;
        ghost->m_waveTrail->setVisible(false);
    }
    if (ghost->m_regularTrail && (!live || ghost->m_regularTrail != live->m_regularTrail)) {
        ghost->m_regularTrail->setVisible(false);
    }
    if (ghost->m_shipStreak && (!live || ghost->m_shipStreak != live->m_shipStreak)) {
        ghost->m_shipStreak->setVisible(false);
    }
    muteParticles(ghost->m_playerGroundParticles, live ? live->m_playerGroundParticles : nullptr);
    muteParticles(ghost->m_trailingParticles, live ? live->m_trailingParticles : nullptr);
    muteParticles(ghost->m_shipClickParticles, live ? live->m_shipClickParticles : nullptr);
    muteParticles(ghost->m_vehicleGroundParticles, live ? live->m_vehicleGroundParticles : nullptr);
    muteParticles(ghost->m_ufoClickParticles, live ? live->m_ufoClickParticles : nullptr);
    muteParticles(ghost->m_robotBurstParticles, live ? live->m_robotBurstParticles : nullptr);
    muteParticles(ghost->m_dashParticles, live ? live->m_dashParticles : nullptr);
    muteParticles(ghost->m_swingBurstParticles1, live ? live->m_swingBurstParticles1 : nullptr);
}

static void resetCollisionLog(PlayerObject* p) {
    if (p->m_collisionLogTop) p->m_collisionLogTop->removeAllObjects();
    if (p->m_collisionLogBottom) p->m_collisionLogBottom->removeAllObjects();
    if (p->m_collisionLogLeft) p->m_collisionLogLeft->removeAllObjects();
    if (p->m_collisionLogRight) p->m_collisionLogRight->removeAllObjects();
    if (p->m_isDart) return; // wave sliding needs its contact history
    p->m_lastCollisionTop = -1;
    p->m_lastCollisionBottom = -1;
    p->m_lastCollisionLeft = -1;
    p->m_lastCollisionRight = -1;
}

static GameObjectType modePortalOf(PlayerObject* p) {
    if (p->m_isDart) return GameObjectType::WavePortal;
    if (p->m_isShip) return GameObjectType::ShipPortal;
    if (p->m_isBall) return GameObjectType::BallPortal;
    if (p->m_isBird) return GameObjectType::UfoPortal;
    if (p->m_isRobot) return GameObjectType::RobotPortal;
    if (p->m_isSpider) return GameObjectType::SpiderPortal;
    if (p->m_isSwing) return GameObjectType::SwingPortal;
    return GameObjectType::CubePortal;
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

// Jump path style: keep holding (true) or one normal click (false)?
// Auto: hold for ship, wave and robot (holding is what matters there),
// one click for cube, ball, UFO, spider and swing.
static bool jumpPathHolds(PlayerObject* p) {
    auto style = settingString("jump-style");
    if (style == "Hold") return true;
    if (style == "Click") return false;
    return p->m_isShip || p->m_isDart || p->m_isRobot;
}

// Copies your icon's full physics state into the ghost.
static void setupGhost(PlayerObject* ghost, PlayerObject* base) {
    // copyAttributes can copy trail pointers; keep each icon's own trails
    auto liveWave = base->m_waveTrail;
    auto liveRegular = base->m_regularTrail;
    auto liveShip = base->m_shipStreak;
    auto ownWave = ghost->m_waveTrail;
    auto ownRegular = ghost->m_regularTrail;
    auto ownShip = ghost->m_shipStreak;

    bool baseMini = base->m_vehicleSize < 1.f;
    if ((ghost->m_vehicleSize < 1.f) != baseMini) ghost->togglePlayerScale(baseMini, true);

    ghost->copyAttributes(base);

    ghost->m_waveTrail = ownWave;
    ghost->m_regularTrail = ownRegular;
    ghost->m_shipStreak = ownShip;
    base->m_waveTrail = liveWave;
    base->m_regularTrail = liveRegular;
    base->m_shipStreak = liveShip;

    ghost->setContentSize(base->getContentSize());
    ghost->setPosition(base->getPosition());
    ghost->setRotation(base->getRotation());
    ghost->m_position = base->m_position;

    ghost->m_yVelocity = base->m_yVelocity;
    ghost->m_fallSpeed = base->m_fallSpeed;
    ghost->m_gravity = base->m_gravity;
    ghost->m_gravityMod = base->m_gravityMod;
    ghost->m_speedMultiplier = base->m_speedMultiplier;
    ghost->m_yStart = base->m_yStart;
    ghost->m_playerSpeed = base->m_playerSpeed;
    ghost->m_vehicleSize = base->m_vehicleSize;
    ghost->m_isUpsideDown = base->m_isUpsideDown;
    ghost->m_isSideways = base->m_isSideways;
    ghost->m_isGoingLeft = base->m_isGoingLeft;
    ghost->m_isSecondPlayer = base->m_isSecondPlayer;
    ghost->m_wasTeleported = base->m_wasTeleported;
    ghost->m_fixGravityBug = base->m_fixGravityBug;
    ghost->m_reverseSync = base->m_reverseSync;
    ghost->m_shipRotation = base->m_shipRotation;
    ghost->m_accelerationOrSpeed = base->m_accelerationOrSpeed;
    ghost->m_isAccelerating = base->m_isAccelerating;
    ghost->m_decreaseBoostSlide = base->m_decreaseBoostSlide;
    ghost->m_totalTime = base->m_totalTime;
    ghost->m_gameModeChangedTime = base->m_gameModeChangedTime;

    ghost->m_isDashing = base->m_isDashing;
    ghost->m_dashX = base->m_dashX;
    ghost->m_dashY = base->m_dashY;
    ghost->m_dashAngle = base->m_dashAngle;
    ghost->m_dashStartTime = base->m_dashStartTime;
    ghost->m_dashRing = base->m_dashRing;

    ghost->m_isOnGround = base->m_isOnGround;
    ghost->m_lastGroundObject = base->m_lastGroundObject;
    ghost->m_lastGroundedPos = base->m_lastGroundedPos;
    ghost->m_lastLandTime = base->m_lastLandTime;
    ghost->m_lastJumpTime = base->m_lastJumpTime;
    ghost->m_lastFlipTime = base->m_lastFlipTime;
    ghost->m_lastSpiderFlipTime = base->m_lastSpiderFlipTime;
    ghost->m_collidedObject = base->m_collidedObject;
    ghost->m_lastCollisionTop = base->m_lastCollisionTop;
    ghost->m_lastCollisionBottom = base->m_lastCollisionBottom;
    ghost->m_lastCollisionLeft = base->m_lastCollisionLeft;
    ghost->m_lastCollisionRight = base->m_lastCollisionRight;
    ghost->m_objectSnappedTo = base->m_objectSnappedTo;
    ghost->m_snapDistance = base->m_snapDistance;
    ghost->m_isOnIce = base->m_isOnIce;

    ghost->m_isOnSlope = base->m_isOnSlope;
    ghost->m_wasOnSlope = base->m_wasOnSlope;
    ghost->m_slopeVelocity = base->m_slopeVelocity;
    ghost->m_currentSlope = base->m_currentSlope;
    ghost->m_currentSlope2 = base->m_currentSlope2;
    ghost->m_yVelocityBeforeSlope = base->m_yVelocityBeforeSlope;
    ghost->m_isCollidingWithSlope = base->m_isCollidingWithSlope;

    ghost->m_jumpBuffered = base->m_jumpBuffered;
    ghost->m_wasJumpBuffered = base->m_wasJumpBuffered;
    ghost->m_wasRobotJump = base->m_wasRobotJump;
    ghost->m_fixRobotJump = base->m_fixRobotJump;
    ghost->m_stateJumpBuffered = base->m_stateJumpBuffered;
    ghost->m_stateRingJump = base->m_stateRingJump;
    ghost->m_touchedRing = base->m_touchedRing;
    ghost->m_touchedCustomRing = base->m_touchedCustomRing;
    ghost->m_touchedGravityPortal = base->m_touchedGravityPortal;
    ghost->m_touchedPad = base->m_touchedPad;
    ghost->m_usedRings = base->m_usedRings;
    ghost->m_touchedRings = base->m_touchedRings;
    ghost->m_touchedForceIds = base->m_touchedForceIds;
    ghost->m_hasEverJumped = base->m_hasEverJumped;
    ghost->m_hasEverHitRing = base->m_hasEverHitRing;
    ghost->m_lastPortalPos = base->m_lastPortalPos;
    ghost->m_lastActivatedPortal = base->m_lastActivatedPortal;

    ghost->m_stateOnGround = base->m_stateOnGround;
    ghost->m_stateBoostX = base->m_stateBoostX;
    ghost->m_stateBoostY = base->m_stateBoostY;
    ghost->m_stateNoAutoJump = base->m_stateNoAutoJump;
    ghost->m_stateDartSlide = base->m_stateDartSlide;
    ghost->m_stateHitHead = base->m_stateHitHead;
    ghost->m_stateFlipGravity = base->m_stateFlipGravity;
    ghost->m_stateForce = base->m_stateForce;
    ghost->m_stateForceVector = base->m_stateForceVector;
    ghost->m_affectedByForces = base->m_affectedByForces;

    ghost->m_isLocked = base->m_isLocked;
    ghost->m_controlsDisabled = base->m_controlsDisabled;
    ghost->m_holdingButtons = base->m_holdingButtons;
    ghost->m_isDead = false;

    if (ghost->m_touchingRings) {
        ghost->m_touchingRings->removeAllObjects();
        if (base->m_touchingRings) ghost->m_touchingRings->addObjectsFromArray(base->m_touchingRings);
    }

    resetCollisionLog(ghost);
    muteGhost(ghost, base);
}

// ---- simulation results -----------------------------------------------------------

struct SimResult {
    size_t steps = 0;       // physics steps simulated before stopping
    bool died = false;      // ghost died
    bool uncertain = false; // stopped at something we can't predict
    CCRect endRect;         // ghost hitbox where it stopped
    bool landed = false;    // touched the ground again after being in the air
    size_t landIndex = 0;   // path point where it landed
    CCRect landRect;        // ghost hitbox where it landed
};

// plan: one entry per frame (true = button held)
static std::vector<bool> makePlan(size_t frames, bool base, size_t start, size_t length) {
    std::vector<bool> plan(frames, base);
    size_t end = length >= HOLD_REST ? frames : std::min(frames, start + length);
    for (size_t i = start; i < end; i++) plan[i] = !base;
    return plan;
}

// ---- PlayLayer ------------------------------------------------------------------------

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

    // ---- ghosts -----------------------------------------------------------------------

    PlayerObject* makeGhost(CCLayer* layer) {
        auto ghost = PlayerObject::create(1, 1, this, layer, true);
        if (!ghost) return nullptr;
        ghost->setPosition({0.f, 105.f});
        layer->addChild(ghost);
        if (!ghost->m_waveTrail) {
            if (auto trail = HardStreak::create()) {
                layer->addChild(trail);
                ghost->m_waveTrail = trail;
            }
        }
        muteGhost(ghost, nullptr);
        return ghost;
    }

    // Gives a fresh ghost the same game mode body + size as "base".
    void shapeGhost(PlayerObject* ghost, PlayerObject* base) {
        if (!ghost || !base) return;
        auto layer = m_fields->ghostLayer;
        auto portal = modePortalOf(base);
        if (portal != GameObjectType::CubePortal) {
            if (ghost->m_waveTrail && ghost->m_waveTrail->getParent() == layer) {
                ghost->m_waveTrail->removeFromParentAndCleanup(true);
            }
            ghost->m_waveTrail = nullptr;
            ghost->switchedToMode(portal);
            if (!ghost->m_waveTrail) {
                if (auto trail = HardStreak::create()) {
                    layer->addChild(trail);
                    ghost->m_waveTrail = trail;
                }
            }
        }
        bool baseMini = base->m_vehicleSize < 1.f;
        if ((ghost->m_vehicleSize < 1.f) != baseMini) ghost->togglePlayerScale(baseMini, true);
        ghost->updatePlayerScale();
        ghost->updatePlayerArt();
        muteGhost(ghost, base);
    }

    // Throws away the old ghosts (and every trail/particle they made) and
    // creates fresh ones shaped like your icon right now.
    void rebuildGhosts() {
        auto f = m_fields.self();
        bool wasSimulating = g_simulating;
        g_simulating = true; // block effects while building

        if (f->ghostLayer) f->ghostLayer->removeFromParentAndCleanup(true);
        g_ghost1 = nullptr;
        g_ghost2 = nullptr;

        f->ghostLayer = CCLayer::create();
        f->ghostLayer->setVisible(false);
        this->addChild(f->ghostLayer, -100);

        g_ghost1 = makeGhost(f->ghostLayer);
        g_ghost2 = makeGhost(f->ghostLayer);
        if (g_ghost1 && m_player1) shapeGhost(g_ghost1, m_player1);
        if (g_ghost2 && m_player2) shapeGhost(g_ghost2, m_player2);

        g_simulating = wasSimulating;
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

        g_movers.clear();
        g_active.clear();
        g_activeSet.clear();
        g_saved.clear();

        rebuildGhosts();
        f->lastForm = m_player1 ? formOf(m_player1) : -1;

        g_botActive = false;
        g_gameHeld = false;
        g_userHolding = false;
        g_stepDt = 0.f;
        g_stepCounter = 0;
        return true;
    }

    // ---- bot control --------------------------------------------------------------------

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

    // ---- status line ----------------------------------------------------------------------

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
                "Path {}  |  Jump {}  |  Auto {}  |  Assists {}{}{}",
                settingBool("show-path") ? "ON" : "off",
                settingBool("show-jump") ? "ON" : "off",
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

    // ---- moving objects: measure how the objects near your path move ---------------------

    void observeMovers() {
        if (!m_player1) return;
        float px = m_player1->getPositionX();
        for (auto it = g_movers.begin(); it != g_movers.end();) {
            GameObject* obj = it->first;
            Mover& m = it->second;
            float x = obj->getPositionX();
            if (x < px - 700.f || x > px + 3000.f) {
                it = g_movers.erase(it);
                continue;
            }
            float y = obj->getPositionY();
            float rot = obj->getRotation();
            if (m.lastTick >= 0 && g_tick > m.lastTick) {
                float dt = static_cast<float>(g_tick - m.lastTick);
                float dx = x - m.lastX;
                float dy = y - m.lastY;
                float dr = rot - m.lastRot;
                if (dr > 180.f) dr -= 360.f;
                if (dr < -180.f) dr += 360.f;
                if (std::fabs(dx) > 0.01f || std::fabs(dy) > 0.01f || std::fabs(dr) > 0.05f) {
                    m.vx = dx / dt;
                    m.vy = dy / dt;
                    m.vr = dr / dt;
                    m.movedTick = g_tick;
                } else if (g_tick - m.movedTick > 4) {
                    m.vx = 0.f;
                    m.vy = 0.f;
                    m.vr = 0.f;
                }
            }
            m.lastX = x;
            m.lastY = y;
            m.lastRot = rot;
            m.lastTick = g_tick;
            ++it;
        }

        g_active.clear();
        g_activeSet.clear();
        for (auto const& entry : g_movers) {
            auto const& m = entry.second;
            if (m.vx == 0.f && m.vy == 0.f && m.vr == 0.f) continue;
            if (std::fabs(m.lastX - px) > 1500.f) continue;
            ActiveMover a;
            a.obj = entry.first;
            a.x = m.lastX;
            a.y = m.lastY;
            a.rot = m.lastRot;
            a.vx = m.vx;
            a.vy = m.vy;
            a.vr = m.vr;
            g_active.push_back(a);
            g_activeSet.insert(entry.first);
            if (g_active.size() >= 64) break;
        }
    }

    // ---- ghost simulation -------------------------------------------------------------------

    SimResult simulatePlan(
        std::vector<bool> const& plan, int spf, bool dual, std::vector<CCPoint>& path
    ) {
        SimResult r;
        // start every prediction from the real level
        restoreMoverPoses();
        restoreSavedObjects(this);

        setupGhost(g_ghost1, m_player1);
        if (dual) setupGhost(g_ghost2, m_player2);

        path.clear();
        path.push_back(g_ghost1->getPosition());
        g_simDied = false;
        g_simUnknown = false;

        bool held = isHoldingJump(g_ghost1);
        bool wasInAir = !g_ghost1->m_isOnGround;
        size_t total = plan.size() * static_cast<size_t>(spf);
        r.steps = total;

        for (size_t i = 0; i < total; i++) {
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

            if (g_trackMovers && !g_active.empty()) applyMoverPoses(static_cast<int>(i) + 1);

            g_ghost1->update(g_stepDt);
            resetCollisionLog(g_ghost1);
            g_injectedThisCheck = false;
            this->checkCollisions(g_ghost1, g_stepDt, false);
            g_ghost1->m_isDead = false;

            if (dual) {
                g_ghost2->update(g_stepDt);
                resetCollisionLog(g_ghost2);
                g_injectedThisCheck = false;
                this->checkCollisions(g_ghost2, g_stepDt, false);
                g_ghost2->m_isDead = false;
            }

            path.push_back(g_ghost1->getPosition());

            // first landing after being in the air
            if (!r.landed) {
                if (!g_ghost1->m_isOnGround) {
                    wasInAir = true;
                } else if (wasInAir) {
                    r.landed = true;
                    r.landIndex = path.size() - 1;
                    r.landRect = g_ghost1->getObjectRect();
                }
            }

            if (g_simDied) {
                r.steps = i;
                r.died = true;
                break;
            }
            if (g_simUnknown) {
                r.steps = i;
                r.uncertain = true;
                break;
            }
        }

        r.endRect = g_ghost1->getObjectRect();
        return r;
    }

    // ---- drawing ------------------------------------------------------------------------------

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

    // dashed line (the jump path), so it can't be mixed up with the other lines
    void drawDashed(std::vector<CCPoint> const& path, ccColor4F color, float width) {
        auto node = m_fields->pathNode;
        if (!node || path.size() < 2) return;
        float const dashOn = 7.f;
        float const dashOff = 5.f;
        bool on = true;
        float left = dashOn; // length left in the current dash or gap
        for (size_t i = 1; i < path.size(); i++) {
            CCPoint a = path[i - 1];
            CCPoint const b = path[i];
            float dx = b.x - a.x;
            float dy = b.y - a.y;
            float segLen = std::sqrt(dx * dx + dy * dy);
            if (segLen > 1500.f) continue; // teleported: no line across the gap
            if (segLen <= 0.001f) continue;
            float ux = dx / segLen;
            float uy = dy / segLen;
            while (segLen > 0.001f) {
                float take = std::min(left, segLen);
                CCPoint p{a.x + ux * take, a.y + uy * take};
                if (on) node->drawSegment(a, p, width, color);
                a = p;
                segLen -= take;
                left -= take;
                if (left <= 0.001f) {
                    on = !on;
                    left = on ? dashOn : dashOff;
                }
            }
        }
    }

    void drawJumpPath(std::vector<CCPoint> const& path, SimResult const& r, float width) {
        auto node = m_fields->pathNode;
        if (!node || path.empty()) return;
        auto color = settingColor("color-jump");
        drawDashed(path, color, width);

        // where you'd land (skipped if landing is where you die)
        bool diesOnLanding = r.died && r.landIndex + 1 >= path.size();
        if (r.landed && !diesOnLanding && r.landIndex < path.size()) {
            node->drawDot(path[r.landIndex], 2.5f + width, color);
            drawBox(r.landRect, color);
        }

        if (r.died) {
            auto death = settingColor("color-death");
            node->drawDot(path.back(), 3.5f + width, death);
            drawBox(r.endRect, death);
        } else if (r.uncertain) {
            node->drawDot(path.back(), 2.5f + width, settingColor("color-unknown"));
        }
    }

    // ---- main path finder (runs once per frame, after physics) ---------------------------------

    void runPathfinder() {
        auto f = m_fields.self();

        bool enabled = settingBool("enabled");
        bool showPath = settingBool("show-path");
        bool showJump = settingBool("show-jump");
        bool autoClick = settingBool("auto-click");

        if (!enabled || (!showPath && !showJump && !autoClick)) {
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

        g_predictSpecials = settingBool("predict-specials");
        g_trackMovers = settingBool("predict-movers");

        int spf = std::clamp(g_stepsPerFrame, 1, 16);
        size_t horizon = static_cast<size_t>(std::max(4, settingInt("lookahead")));
        size_t margin = static_cast<size_t>(std::clamp(settingInt("click-margin"), 0, 10));
        bool dual = m_gameState.m_isDualMode && g_ghost2 && m_player2;
        bool base = g_userHolding;   // what you are doing
        bool startHeld = g_gameHeld; // what the game has right now

        static size_t const lengths[] = {1, 2, 3, 5, 8, 13, HOLD_REST};

        // ---- start a prediction session ----
        if (g_trackMovers) {
            observeMovers();
        } else {
            g_movers.clear();
            g_active.clear();
            g_activeSet.clear();
        }
        g_saved.clear();
        g_savedActivatedIDs = m_gameState.m_activatedObjectIDs;
        g_moversApplied = false;
        g_simulating = true;

        // 1) your path: keep doing what you're doing
        std::vector<bool> yours(horizon, base);
        std::vector<CCPoint> yoursPath, planPath, tmpPath;
        SimResult yr = simulatePlan(yours, spf, dual, yoursPath);
        bool yoursSafe = !yr.died;

        if (yr.died && yr.steps == 0) f->instantDeaths++;
        else f->instantDeaths = 0;

        // 1b) jump path: where you'd go if you clicked right now
        //     (or let go, if the button is already held)
        std::vector<CCPoint> jumpPath;
        SimResult jr;
        bool haveJump = false;
        if (showJump && !g_botActive) {
            // at least ~0.65s (156 physics steps), enough for a whole jump at any FPS
            size_t minFrames = static_cast<size_t>((156 + spf - 1) / spf);
            size_t jumpFrames = std::max(horizon, minFrames);
            std::vector<bool> jumpPlan;
            if (startHeld) {
                jumpPlan.assign(jumpFrames, false);
            } else {
                // a normal click is about 0.08s (20 physics steps)
                size_t clickFrames = static_cast<size_t>(std::max(1, (20 + spf - 1) / spf));
                size_t length = jumpPathHolds(m_player1) ? HOLD_REST : clickFrames;
                jumpPlan = makePlan(jumpFrames, false, 0, length);
            }
            jr = simulatePlan(jumpPlan, spf, dual, jumpPath);
            haveJump = true;
        }

        std::vector<bool> plan; // plan to draw in blue
        SimResult planResult;
        bool havePlan = false;
        bool actNow = false;    // start a new bot plan this frame
        bool keepCommitted = false;

        if (!yoursSafe && (showPath || autoClick)) {
            size_t deathFrame = yr.steps / static_cast<size_t>(spf);

            // 2) if the bot is already doing something, keep doing it if it works
            if (g_botActive && f->commitPos < f->committed.size()) {
                std::vector<bool> rest(f->committed.begin() + f->commitPos, f->committed.end());
                rest.resize(horizon, base);
                SimResult cr = simulatePlan(rest, spf, dual, tmpPath);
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
                    SimResult pr = simulatePlan(p, spf, dual, tmpPath);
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
                    SimResult pr = simulatePlan(p, spf, dual, tmpPath);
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

        // ---- end the session: put the real level back exactly ----
        restoreMoverPoses();
        restoreSavedObjects(this);
        g_simulating = false;
        g_simDied = false;
        g_simUnknown = false;
        muteGhost(g_ghost1, m_player1);
        if (g_ghost2) muteGhost(g_ghost2, m_player2);

        // ---- draw ----
        clearPath();
        float width = std::clamp(settingFloat("line-width"), 0.2f, 5.f);
        if (haveJump) {
            drawJumpPath(jumpPath, jr, width);
            f->usedThisAttempt = true;
        }
        if (showPath) {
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

    // ---- PlayLayer hooks ------------------------------------------------------------------------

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
        for (auto& entry : g_movers) {
            entry.second.lastTick = -1; // objects jump back at a reset
            entry.second.vx = 0.f;
            entry.second.vy = 0.f;
            entry.second.vr = 0.f;
        }
        g_active.clear();
        g_activeSet.clear();
        PlayLayer::resetLevel();
        g_gameHeld = g_userHolding;
    }

    void onQuit() {
        g_ghost1 = nullptr;
        g_ghost2 = nullptr;
        g_botActive = false;
        g_simulating = false;
        g_movers.clear();
        g_active.clear();
        g_activeSet.clear();
        g_saved.clear();
        PlayLayer::onQuit();
    }
};

// ---- GJBaseGameLayer ---------------------------------------------------------------------------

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

    // What the ghost collides with during a prediction.
    void collisionCheckObjects(
        PlayerObject* player, std::vector<GameObject*>* objects, int objectCount, float dt
    ) {
        if (!g_simulating) {
            GJBaseGameLayer::collisionCheckObjects(player, objects, objectCount, dt);
            return;
        }
        if (!isGhost(player) || !objects) return; // only the ghost collides while predicting

        auto& filtered = g_scratch;
        filtered.clear();
        if (filtered.capacity() < static_cast<size_t>(std::max(0, objectCount))) {
            filtered.reserve(static_cast<size_t>(std::max(0, objectCount)));
        }
        CCRect playerRect = player->getObjectRect();
        GameObject* real1 = m_player1;
        GameObject* real2 = m_player2;
        int count = std::min(objectCount, static_cast<int>(objects->size()));

        for (int i = 0; i < count; i++) {
            auto obj = objects->at(static_cast<size_t>(i));
            if (!obj || obj == real1 || obj == real2 || isGhostObject(obj)) continue;
            if (g_moversApplied && g_activeSet.count(obj)) continue; // added below

            switch (classify(obj)) {
                case SimAction::Include: {
                    auto type = obj->m_objectType;
                    if (isMoverType(type)) {
                        if (g_trackMovers) noteMoverCandidate(obj);
                    } else if (obj->getObjectRect().intersectsRect(playerRect)) {
                        noteActivated(obj); // save before GD changes it
                    }
                    filtered.push_back(obj);
                    break;
                }
                case SimAction::Unknown:
                    if (obj->getObjectRect().intersectsRect(playerRect)) g_simUnknown = true;
                    break;
                case SimAction::Skip:
                default:
                    break;
            }
        }

        // moving objects at their predicted positions
        if (g_moversApplied && !g_injectedThisCheck) {
            g_injectedThisCheck = true;
            CCRect area = playerRect;
            area.origin.x -= 60.f;
            area.origin.y -= 60.f;
            area.size.width += 120.f;
            area.size.height += 120.f;
            for (auto const& a : g_active) {
                if (a.obj->getObjectRect().intersectsRect(area)) filtered.push_back(a.obj);
            }
        }

        GJBaseGameLayer::collisionCheckObjects(
            player, &filtered, static_cast<int>(filtered.size()), dt
        );
    }

    bool canBeActivatedByPlayer(PlayerObject* player, EffectGameObject* object) {
        if (g_simulating && !isGhost(player)) return false;
        return GJBaseGameLayer::canBeActivatedByPlayer(player, object);
    }

    void playerTouchedRing(PlayerObject* player, RingObject* ring) {
        if (g_simulating) {
            if (isGhost(player) && ring) applyRingJump(player, ring);
            return;
        }
        if (!player || !ring) return;
        GJBaseGameLayer::playerTouchedRing(player, ring);
    }

    void playerTouchedTrigger(PlayerObject* player, EffectGameObject* object) {
        if (g_simulating) return;
        GJBaseGameLayer::playerTouchedTrigger(player, object);
    }

    void bumpPlayer(PlayerObject* player, EffectGameObject* object) {
        if (g_simulating) {
            if (!isGhost(player) || !object) return;
            noteActivated(object);
            GJBaseGameLayer::bumpPlayer(player, object);
            return;
        }
        GJBaseGameLayer::bumpPlayer(player, object);
    }

    void flipGravity(PlayerObject* player, bool flip, bool noEffects) {
        if (g_simulating) {
            if (player) player->flipGravity(flip, true); // only the ghost, no effects
            return;
        }
        GJBaseGameLayer::flipGravity(player, flip, noEffects);
    }

    void gameEventTriggered(GJGameEvent event, int material, int playerID) {
        if (g_simulating) return;
        GJBaseGameLayer::gameEventTriggered(event, material, playerID);
    }

    CCParticleSystemQuad* spawnParticle(
        char const* plist, int zOrder, tCCPositionType positionType, CCPoint position
    ) {
        if (g_simulating) return nullptr;
        return GJBaseGameLayer::spawnParticle(plist, zOrder, positionType, position);
    }

    CCParticleSystemQuad* createParticle(
        int objectType, char const* plistName, int tag, tCCPositionType positionType
    ) {
        if (g_simulating) return nullptr;
        return GJBaseGameLayer::createParticle(objectType, plistName, tag, positionType);
    }

    CCParticleSystemQuad* claimParticle(std::string key, int zLayer) {
        if (g_simulating) return nullptr;
        return GJBaseGameLayer::claimParticle(key, zLayer);
    }

    CCParticleSystemQuad* createCustomParticle(
        std::string const& key, ParticleStruct const& particleStruct, int minimum, bool dontAdd
    ) {
        if (g_simulating) return nullptr;
        return GJBaseGameLayer::createCustomParticle(key, particleStruct, minimum, dontAdd);
    }

    CCParticleSystemQuad* claimCustomParticle(
        std::string const& key, ParticleStruct const& particleStruct, int zLayer, int zOrder,
        int uiObject, bool dontAdd
    ) {
        if (g_simulating) return nullptr;
        return GJBaseGameLayer::claimCustomParticle(key, particleStruct, zLayer, zOrder, uiObject, dontAdd);
    }
};

// ---- PlayerObject ------------------------------------------------------------------------------

class $modify(BufferPlayerObject, PlayerObject) {
    void update(float dt) {
        if (isGhost(this) && !g_simulating) return; // ghosts only move in predictions
        PlayerObject::update(dt);
        if (g_simulating) return;
        auto pl = PlayLayer::get();
        if (pl && this == pl->m_player1) {
            g_stepDt = dt;   // copy the real physics step size
            g_stepCounter++; // count steps per frame
            g_tick++;
        }
    }

    void ringJump(RingObject* ring, bool skipCheck) {
        if (g_simulating) {
            if (g_applyingRing) {
                PlayerObject::ringJump(ring, skipCheck);
                return;
            }
            if (isGhost(this)) applyRingJump(this, ring);
            return;
        }
        if (isGhost(this)) return;
        PlayerObject::ringJump(ring, skipCheck);
    }

    void incrementJumps() {
        if (g_simulating || isGhost(this)) return; // don't count ghost jumps in your stats
        PlayerObject::incrementJumps();
    }

    void playerDestroyed(bool noEffects) {
        if (isGhost(this)) {
            m_isDead = false;
            return;
        }
        if (g_simulating) return;
        PlayerObject::playerDestroyed(noEffects);
    }

    void playSpiderDashEffect(CCPoint from, CCPoint to) {
        if (g_simulating) return;
        PlayerObject::playSpiderDashEffect(from, to);
    }

    void playBumpEffect(int objectType, GameObject* object) {
        if (g_simulating) return;
        PlayerObject::playBumpEffect(objectType, object);
    }

    void spawnCircle() {
        if (g_simulating) return;
        PlayerObject::spawnCircle();
    }

    void spawnDualCircle() {
        if (g_simulating) return;
        PlayerObject::spawnDualCircle();
    }

    void spawnPortalCircle(ccColor3B color, float startRadius) {
        if (g_simulating) return;
        PlayerObject::spawnPortalCircle(color, startRadius);
    }

    void spawnScaleCircle() {
        if (g_simulating) return;
        PlayerObject::spawnScaleCircle();
    }

    void createFadeOutDartStreak() {
        if (isGhost(this)) return;
        PlayerObject::createFadeOutDartStreak();
    }

    void fadeOutStreak2(float duration) {
        if (isGhost(this)) return;
        PlayerObject::fadeOutStreak2(duration);
    }

    void activateStreak() {
        if (isGhost(this)) return;
        PlayerObject::activateStreak();
    }
};

// ---- level objects: no effects, triggers or "used" state from the ghost -----------------------

class $modify(BufferEnhancedObject, EnhancedGameObject) {
    void activatedByPlayer(PlayerObject* player) {
        if (g_simulating) {
            noteActivated(this);
            if (typeinfo_cast<RingObject*>(this)) return; // orbs: handled by applyRingJump
            EnhancedGameObject::activatedByPlayer(player);
            return;
        }
        EnhancedGameObject::activatedByPlayer(player);
    }

    void powerOnObject(int state) {
        if (g_simulating) {
            noteActivated(this);
            if (typeinfo_cast<RingObject*>(this)) return;
            EnhancedGameObject::powerOnObject(state);
            return;
        }
        EnhancedGameObject::powerOnObject(state);
    }
};

class $modify(BufferEffectObject, EffectGameObject) {
    void triggerObject(GJBaseGameLayer* layer, int uniqueID, std::vector<int> const* remapKeys) {
        if (g_simulating) return;
        EffectGameObject::triggerObject(layer, uniqueID, remapKeys);
    }
};

class $modify(BufferGameObject, GameObject) {
    void playShineEffect() {
        if (g_simulating) return;
        GameObject::playShineEffect();
    }

    void activateObject() {
        if (g_simulating) {
            noteActivated(this);
            return;
        }
        GameObject::activateObject();
    }

    void deactivateObject(bool deactivate) {
        if (g_simulating) return;
        GameObject::deactivateObject(deactivate);
    }
};

class $modify(BufferRingObject, RingObject) {
    void spawnCircle() {
        if (g_simulating) return;
        RingObject::spawnCircle();
    }

    void powerOnObject(int state) {
        if (g_simulating) {
            noteActivated(this);
            return;
        }
        RingObject::powerOnObject(state);
    }

    void triggerActivated(float xPosition) {
        if (g_simulating) {
            noteActivated(this);
            return;
        }
        RingObject::triggerActivated(xPosition);
    }
};

class $modify(BufferHardStreak, HardStreak) {
    void addPoint(CCPoint point) {
        if (g_simulating) return;
        HardStreak::addPoint(point);
    }
};

// ---- pause menu: settings button -----------------------------------------------------------------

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

// ---- keybinds: toggle while playing ----------------------------------------------------------------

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
        "key-toggle-jump",
        [](Keybind const&, bool down, bool repeat, double) -> bool {
            if (down && !repeat) toggleSetting("show-jump", "jump path");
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
