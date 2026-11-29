// Jump / fall prediction.
//
// Every frame, an invisible copy of each player is stepped forward with the
// game's own movement code (PlayerObject::update, collidedWithObject, ringJump,
// bumpPlayer, ...). Collisions are dispatched by this file instead of the
// game's checkCollisions, so triggers, coins, checkpoints, portals that move
// the camera and other level state are never touched. Hooks below block the
// few side effects the player functions still have (effects, stats, deaths,
// orb/pad "used" flags) while a simulation runs.

#include "Shared.hpp"

#include <Geode/modify/PlayerObject.hpp>
#include <Geode/modify/GJBaseGameLayer.hpp>
#include <Geode/modify/PlayLayer.hpp>
#include <Geode/modify/EnhancedGameObject.hpp>
#include <Geode/modify/RingObject.hpp>
#include <Geode/modify/GameObject.hpp>

#include <algorithm>
#include <cmath>

namespace bi {
    bool g_simulating = false;
    bool g_simDied = false;
    std::unordered_set<GameObject*> g_simActivated;
    float g_lastUpdateDt = 0.f;
    float g_lastCollisionDt = 0.f;
    PlayerObject* g_fakes[2] = {nullptr, nullptr};
}

using namespace bi;

namespace {
    namespace ids {
        constexpr int SlowSpeedPortal = 200;
        constexpr int NormalSpeedPortal = 201;
        constexpr int FastSpeedPortal = 202;
        constexpr int FasterSpeedPortal = 203;
        constexpr int FastestSpeedPortal = 1334;
        constexpr int DBlock = 1755;          // allow wave drag
        constexpr int JBlock = 1813;          // stop jump buffer
        constexpr int SBlock = 1829;          // stop dash
        constexpr int HBlock = 1859;          // allow head collision
        constexpr int GravityFlipBlock = 2866;
        constexpr int ToggleOrb = 1594;
    }

    enum class Mark {
        Orb, OrbUsed, DashOrb, DashOrbUsed, Pad, Portal,
        DBlock, JBlock, SBlock, HBlock, Land, Death,
    };

    struct Marker {
        CCPoint pos;
        Mark kind;
    };

    struct Candidate {
        GameObject* obj;
        CCRect rect;
        GameObjectType type;
        int id;
        float radius;
    };

    struct SimResult {
        std::vector<CCPoint> points;
        std::vector<Marker> markers;
    };

    struct SimGuard {
        SimGuard() { g_simulating = true; }
        ~SimGuard() {
            g_simulating = false;
            g_simDied = false;
            g_simActivated.clear();
        }
    };

    bool isHolding(PlayerObject* p) {
        auto it = p->m_holdingButtons.find(static_cast<int>(PlayerButton::Jump));
        if (it != p->m_holdingButtons.end()) return it->second;
        return p->m_jumpBuffered;
    }

    int modeSignature(PlayerObject* p) {
        return (p->m_isShip << 0) | (p->m_isBird << 1) | (p->m_isBall << 2) | (p->m_isDart << 3)
            | (p->m_isRobot << 4) | (p->m_isSpider << 5) | (p->m_isSwing << 6)
            | ((p->m_vehicleSize < 1.f) << 7) | (p->m_isSideways << 8) | (p->m_isPlatformer << 9);
    }

    void copyDict(CCDictionary* dst, CCDictionary* src) {
        if (!dst || !src || dst == src) return;
        dst->removeAllObjects();
        for (auto [key, value] : CCDictionaryExt<intptr_t, CCObject>(src)) {
            dst->setObject(value, key);
        }
    }

    // Copy the movement state of the real player into the fake one.
    void syncFake(PlayerObject* fake, PlayerObject* real) {
        if (modeSignature(fake) != modeSignature(real)) {
            fake->copyAttributes(real);
        }
        if (fake->m_isUpsideDown != real->m_isUpsideDown) {
            fake->flipGravity(real->m_isUpsideDown, true);
        }

        fake->setPosition(real->getPosition());
        fake->setRotation(real->getRotation());

#define BI_COPY(field) fake->field = real->field
        BI_COPY(m_positionX);
        BI_COPY(m_positionY);
        BI_COPY(m_position);

        BI_COPY(m_wasTeleported);
        BI_COPY(m_fixGravityBug);
        BI_COPY(m_reverseSync);
        BI_COPY(m_yVelocityBeforeSlope);
        BI_COPY(m_dashX);
        BI_COPY(m_dashY);
        BI_COPY(m_dashAngle);
        BI_COPY(m_dashStartTime);
        BI_COPY(m_dashRing);
        BI_COPY(m_slopeStartTime);
        BI_COPY(m_maybeLastGroundObject);
        BI_COPY(m_lastCollisionBottom);
        BI_COPY(m_lastCollisionTop);
        BI_COPY(m_lastCollisionLeft);
        BI_COPY(m_lastCollisionRight);
        BI_COPY(m_prevCollisionBottom);
        BI_COPY(m_prevCollisionTop);
        BI_COPY(m_currentSlope2);
        BI_COPY(m_preLastGroundObject);
        BI_COPY(m_slopeAngle);
        BI_COPY(m_slopeSlidingMaybeRotated);
        BI_COPY(m_collidedObject);
        BI_COPY(m_lastGroundObject);
        BI_COPY(m_collidingWithLeft);
        BI_COPY(m_collidingWithRight);
        BI_COPY(m_scaleXRelated2);
        BI_COPY(m_groundYVelocity);
        BI_COPY(m_yVelocityRelated);
        BI_COPY(m_scaleXRelated3);
        BI_COPY(m_collidingBetweenSteps);
        BI_COPY(m_scaleXRelated4);
        BI_COPY(m_scaleXRelated5);
        BI_COPY(m_isCollidingWithSlope);
        BI_COPY(m_noPotentialSlope);
        BI_COPY(m_currentPotentialSlope);
        BI_COPY(m_currentSlope);
        BI_COPY(m_slopeCenterOffset);
        BI_COPY(m_collidingWithSlopeId);
        BI_COPY(m_slopeIsDownhill);
        BI_COPY(m_slopeAngleRadians);
        BI_COPY(m_rotateObjectsRelated);
        BI_COPY(m_potentialSlopeMap);
        BI_COPY(m_rotationSpeed);
        BI_COPY(m_rotateSpeed);
        BI_COPY(m_isRotating);
        BI_COPY(m_ballSpinning);
        BI_COPY(m_speedMultiplier);
        BI_COPY(m_yStart);
        BI_COPY(m_gravity);
        BI_COPY(m_gameModeChangedTime);
        BI_COPY(m_ringJumpedSincePress);
        BI_COPY(m_hasStartedFalling);
        BI_COPY(m_landedSinceFlip);
        BI_COPY(m_lastJumpTime);
        BI_COPY(m_lastFlipTime);
        BI_COPY(m_lastSpiderFlipTime);
        BI_COPY(m_accelerationOrSpeed);
        BI_COPY(m_snapDistance);
        BI_COPY(m_usedRingThisStep);
        BI_COPY(m_usedRings);
        BI_COPY(m_objectSnappedTo);
        BI_COPY(m_specialGroundHit);
        BI_COPY(m_slopeRotation);
        BI_COPY(m_currentSlopeYVelocity);
        BI_COPY(m_lastSlopeSnapY);
        BI_COPY(m_lastSlopeSnapOffset);
        BI_COPY(m_lastSlopeSnapAtFarEdge);
        BI_COPY(m_lastSlopeSnapAtNearEdge);
        BI_COPY(m_isAccelerating);
        BI_COPY(m_isCurrentSlopeTop);
        BI_COPY(m_collidedTopMinY);
        BI_COPY(m_collidedBottomMaxY);
        BI_COPY(m_collidedLeftMaxX);
        BI_COPY(m_collidedRightMinX);
        BI_COPY(m_maybeIsColliding);
        BI_COPY(m_jumpBuffered);
        BI_COPY(m_stateRingJump);
        BI_COPY(m_wasJumpBuffered);
        BI_COPY(m_wasRobotJump);
        BI_COPY(m_stateJumpBuffered);
        BI_COPY(m_statePreJump);
        BI_COPY(m_touchedRing);
        BI_COPY(m_touchedCustomRing);
        BI_COPY(m_touchedGravityPortal);
        BI_COPY(m_brokeBlockSincePress);
        BI_COPY(m_jumpRelatedAC2);
        BI_COPY(m_touchedPad);
        BI_COPY(m_yVelocity);
        BI_COPY(m_fallSpeed);
        BI_COPY(m_isOnSlope);
        BI_COPY(m_wasOnSlope);
        BI_COPY(m_slopeVelocity);
        BI_COPY(m_slopeResnapped);
        BI_COPY(m_isOnGround);
        BI_COPY(m_isGoingLeft);
        BI_COPY(m_reverseCooldown);
        BI_COPY(m_maybeReverseSpeed);
        BI_COPY(m_reverseSyncStep);
        BI_COPY(m_ballRollSpeed);
        BI_COPY(m_isDashing);
        BI_COPY(m_groundObjectMaterial);
        BI_COPY(m_playerSpeed);
        BI_COPY(m_shipRotation);
        BI_COPY(m_lastPortalPos);
        BI_COPY(m_touchingGround);
        BI_COPY(m_lastLandTime);
        BI_COPY(m_decelerationRamp);
        BI_COPY(m_isRising);
        BI_COPY(m_lastGroundXDeltaTime);
        BI_COPY(m_decreaseBoostSlide);
        BI_COPY(m_isLocked);
        BI_COPY(m_controlsDisabled);
        BI_COPY(m_lastGroundedPos);
        BI_COPY(m_touchedRings);
        BI_COPY(m_lastActivatedPortal);
        BI_COPY(m_hasEverJumped);
        BI_COPY(m_hasEverHitRing);
        BI_COPY(m_totalTime);
        BI_COPY(m_diagonalYStep);
        BI_COPY(m_stateOnGround);
        BI_COPY(m_stateBoostY);
        BI_COPY(m_stateBoostX);
        BI_COPY(m_stateNoWallPush);
        BI_COPY(m_stateScale);
        BI_COPY(m_platformerXVelocity);
        BI_COPY(m_holdingRight);
        BI_COPY(m_holdingLeft);
        BI_COPY(m_leftPressedFirst);
        BI_COPY(m_platformXMove);
        BI_COPY(m_hasPlatformMomentum);
        BI_COPY(m_platformMomentum);
        BI_COPY(m_forcedSlopeSlide);
        BI_COPY(m_isSliding);
        BI_COPY(m_slopeSpeedBonus);
        BI_COPY(m_isOnIce);
        BI_COPY(m_platformRideTime);
        BI_COPY(m_wasTouchingGround);
        BI_COPY(m_wasCollidingTopOrBottom);
        BI_COPY(m_slopeJumpCount);
        BI_COPY(m_slopeJumpResetTime);
        BI_COPY(m_changedDirectionsTime);
        BI_COPY(m_slopeEndTime);
        BI_COPY(m_isMoving);
        BI_COPY(m_forcedSlideLeft);
        BI_COPY(m_forcedSlideRight);
        BI_COPY(m_lastSlideLeft);
        BI_COPY(m_slideSlopeAngle);
        BI_COPY(m_stateNoAutoJump);
        BI_COPY(m_stateDartSlide);
        BI_COPY(m_stateHitHead);
        BI_COPY(m_stateFlipGravity);
        BI_COPY(m_gravityMod);
        BI_COPY(m_stateForce);
        BI_COPY(m_stateForceVector);
        BI_COPY(m_affectedByForces);
        BI_COPY(m_touchedForceIds);
        BI_COPY(m_lastMovedTime);
        BI_COPY(m_playerSpeedAC);
        BI_COPY(m_fixRobotJump);
        BI_COPY(m_holdingButtons);
        BI_COPY(m_inputsLocked);
        BI_COPY(m_fallStartY);
        BI_COPY(m_ignoreDamage);
        BI_COPY(m_enable22Changes);
        BI_COPY(m_enableImpulseFix);
#undef BI_COPY

        fake->m_isDead = false;
        fake->m_canPlaceCheckpoint = false;
        fake->m_shouldTryPlacingCheckpoint = false;
        fake->m_playEffects = false;

        copyDict(fake->m_collisionLogTop, real->m_collisionLogTop);
        copyDict(fake->m_collisionLogBottom, real->m_collisionLogBottom);
        copyDict(fake->m_collisionLogLeft, real->m_collisionLogLeft);
        copyDict(fake->m_collisionLogRight, real->m_collisionLogRight);

        // Orb contact is handled by the simulation itself; a copied list would go stale
        // as soon as the fake player moves away from the orbs the real one is in.
        if (fake->m_touchingRings) fake->m_touchingRings->removeAllObjects();
    }

    // The steps below mirror what the game does around its collision pass.
    void simResetCollisionLog(PlayerObject* p) {
        if (p->m_collisionLogTop) p->m_collisionLogTop->removeAllObjects();
        if (p->m_collisionLogBottom) p->m_collisionLogBottom->removeAllObjects();
        if (p->m_collisionLogLeft) p->m_collisionLogLeft->removeAllObjects();
        if (p->m_collisionLogRight) p->m_collisionLogRight->removeAllObjects();
        p->m_prevCollisionBottom = p->m_lastCollisionBottom;
        p->m_prevCollisionTop = p->m_lastCollisionTop;
        p->m_lastCollisionBottom = -1;
        p->m_lastCollisionTop = -1;
        p->m_lastCollisionLeft = -1;
        p->m_lastCollisionRight = -1;
    }

    void simPreCollision(PlayerObject* p) {
        p->m_wasTeleported = false;
        p->m_usedRingThisStep = false;
        p->m_collidedTopMinY = 0.0;
        p->m_collidedBottomMaxY = 0.0;
        p->m_collidedLeftMaxX = 0.0;
        p->m_collidedRightMinX = 0.0;
        p->m_wasOnSlope = p->m_isOnSlope;
        p->m_isOnSlope = false;
        p->m_wasTouchingGround = p->m_touchingGround;
        if (p->m_touchingGround && !p->m_forcedSlideLeft && !p->m_forcedSlideRight && p->m_slopeJumpCount > 0) {
            p->m_slopeJumpCount = 0;
            p->m_slopeJumpResetTime = p->m_totalTime;
        }
        if (!p->m_noPotentialSlope) p->m_noPotentialSlope = true;
        else p->m_currentPotentialSlope = nullptr;
        p->m_potentialSlopeMap.clear();
        if (auto slope = p->m_currentPotentialSlope) p->m_potentialSlopeMap[slope->m_uniqueID] = slope;
        if (auto slope = p->m_currentSlope) p->m_potentialSlopeMap[slope->m_uniqueID] = slope;
    }

    void simCollideBottom(PlayerObject* p, float y) {
        if (p->m_collidedBottomMaxY == 0.0) p->m_collidedBottomMaxY = y;
        else p->m_collidedBottomMaxY = p->m_isUpsideDown
            ? std::min<double>(p->m_collidedBottomMaxY, y)
            : std::max<double>(p->m_collidedBottomMaxY, y);
    }

    void simCollideTop(PlayerObject* p, float y) {
        if (p->m_collidedTopMinY == 0.0) p->m_collidedTopMinY = y;
        else p->m_collidedTopMinY = p->m_isUpsideDown
            ? std::max<double>(p->m_collidedTopMinY, y)
            : std::min<double>(p->m_collidedTopMinY, y);
    }

    void simUpdateStateVariables(PlayerObject* p) {
        p->m_stateNoAutoJump--;
        p->m_stateDartSlide--;
        p->m_stateFlipGravity--;
        p->m_stateHitHead--;
        p->m_stateOnGround--;
        p->m_stateBoostX--;
        p->m_stateBoostY--;
        p->m_stateNoWallPush--;
        p->m_stateScale--;
        p->m_stateForce--;
        p->m_stateForceVector = CCPoint {0.f, 0.f};
        p->m_touchedForceIds.clear();
    }

    void simUpdateJumpVariables(PlayerObject* p) {
        p->m_stateJumpBuffered = p->m_jumpBuffered;
        p->m_statePreJump = p->m_stateRingJump;
        p->m_touchedRing = false;
        p->m_touchedCustomRing = false;
        p->m_touchedGravityPortal = false;
        p->m_brokeBlockSincePress = false;
    }

    bool isFlyingMode(PlayerObject* p) {
        return p->m_isShip || p->m_isBird || p->m_isDart || p->m_isSwing;
    }

    // Floor and ceiling of the play area (the game's ground / roof).
    void simBounds(GJBaseGameLayer* layer, PlayerObject* p, PlayerObject* other) {
        float height = 0.f;
        if (isFlyingMode(p)) height = 300.f;
        else if (p->m_isBall || p->m_isSpider) height = 240.f;

        if (layer->m_gameState.m_isDualMode) {
            bool otherFlying = other && isFlyingMode(other);
            height = (isFlyingMode(p) || otherFlying) ? 300.f : 270.f;
        }

        float floorY = 90.f;
        float ceilY = 1.0e9f;
        if (height > 0.f) {
            floorY = std::max(90.f, layer->m_gameState.m_portalY - height / 2.f);
            ceilY = floorY + height;
        }

        auto const& rect = p->getObjectRect();
        if (rect.getMinY() <= floorY) {
            if (p->m_isUpsideDown) simCollideTop(p, floorY);
            else simCollideBottom(p, floorY);
        }
        if (rect.getMaxY() >= ceilY) {
            if (p->m_isUpsideDown) simCollideBottom(p, ceilY);
            else simCollideTop(p, ceilY);
        }
    }

    float bumpModFor(PlayerObject* p, GameObjectType type) {
        if (type == GameObjectType::PinkJumpPad) {
            if (p->m_isShip) return .35f;
            if (p->m_isBird) return .4f;
            if (p->m_isBall || p->m_isSpider) return .7f;
            return .65f;
        }
        if (type == GameObjectType::RedJumpPad) {
            if (p->m_isShip) return p->m_vehicleSize < 1.f ? .95f : .63f;
            if (p->m_isBird) return p->m_vehicleSize < 1.f ? .98f : .6f;
            return 1.25f;
        }
        return 1.f;
    }

    bool isCollisionRelevant(GameObject* obj) {
        if (obj->m_isNoTouch || obj->m_isGroupDisabled || obj->m_isDisabled) return false;
        switch (obj->m_objectID) {
            case ids::SlowSpeedPortal: case ids::NormalSpeedPortal: case ids::FastSpeedPortal:
            case ids::FasterSpeedPortal: case ids::FastestSpeedPortal:
            case ids::DBlock: case ids::JBlock: case ids::SBlock: case ids::HBlock:
            case ids::GravityFlipBlock:
                return true;
            default: break;
        }
        switch (obj->m_objectType) {
            case GameObjectType::Solid:
            case GameObjectType::Breakable:
            case GameObjectType::Slope:
            case GameObjectType::Hazard:
            case GameObjectType::AnimatedHazard:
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
            case GameObjectType::SpiderOrb:
            case GameObjectType::DashRing:
            case GameObjectType::GravityDashRing:
            case GameObjectType::CustomRing:
            case GameObjectType::TeleportOrb:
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
            case GameObjectType::DualPortal:
            case GameObjectType::SoloPortal:
            case GameObjectType::TeleportPortal:
                return true;
            default:
                return false;
        }
    }

    // Width of one x section in m_sections, measured from the objects in it.
    float measureSectionWidth(GJBaseGameLayer* layer) {
        auto& sections = layer->m_sections;
        auto& sizes = layer->m_sectionSizes;
        size_t columns = std::min(sections.size(), sizes.size());
        double low = 0.0, high = 1.0e12;
        int samples = 0;
        for (size_t xi = 1; xi < columns && samples < 400; xi++) {
            auto column = sections[xi];
            auto sizeColumn = sizes[xi];
            if (!column || !sizeColumn) continue;
            size_t rows = std::min(column->size(), sizeColumn->size());
            for (size_t yi = 0; yi < rows; yi++) {
                auto objects = (*column)[yi];
                int count = (*sizeColumn)[yi];
                if (!objects || count <= 0) continue;
                count = std::min<int>(count, static_cast<int>(objects->size()));
                for (int k = 0; k < count; k++) {
                    auto obj = (*objects)[k];
                    if (!obj) continue;
                    double x = obj->getPositionX();
                    if (x <= 0.0) continue;
                    low = std::max(low, x / static_cast<double>(xi + 1));
                    high = std::min(high, x / static_cast<double>(xi));
                    samples++;
                    break;
                }
            }
        }
        if (samples >= 3 && low > 5.0 && high < 5000.0 && low <= high * 1.05) {
            return static_cast<float>((low + high) / 2.0);
        }
        return 0.f;
    }

    void collectCandidates(GJBaseGameLayer* layer, float sectionWidth, float minX, float maxX,
                           std::vector<Candidate>& out, float& maxWidth) {
        out.clear();
        maxWidth = 0.f;
        auto& sections = layer->m_sections;
        auto& sizes = layer->m_sectionSizes;
        int columns = static_cast<int>(std::min(sections.size(), sizes.size()));
        if (columns <= 0) return;

        // two extra columns on each side in case the measured width is slightly off
        int first = std::max(0, static_cast<int>(std::floor(minX / sectionWidth)) - 2);
        int last = std::min(columns - 1, static_cast<int>(std::floor(maxX / sectionWidth)) + 2);

        for (int xi = first; xi <= last; xi++) {
            auto column = sections[xi];
            auto sizeColumn = sizes[xi];
            if (!column || !sizeColumn) continue;
            size_t rows = std::min(column->size(), sizeColumn->size());
            for (size_t yi = 0; yi < rows; yi++) {
                auto objects = (*column)[yi];
                int count = (*sizeColumn)[yi];
                if (!objects || count <= 0) continue;
                count = std::min<int>(count, static_cast<int>(objects->size()));
                for (int k = 0; k < count; k++) {
                    auto obj = (*objects)[k];
                    if (!obj || !isCollisionRelevant(obj)) continue;
                    Candidate c;
                    c.obj = obj;
                    c.rect = obj->getObjectRect();
                    c.type = obj->m_objectType;
                    c.id = obj->m_objectID;
                    c.radius = obj->m_objectRadius;
                    if (c.rect.size.width <= 0.f && c.rect.size.height <= 0.f && c.radius <= 0.f) continue;
                    maxWidth = std::max(maxWidth, c.rect.size.width);
                    out.push_back(c);
                }
            }
        }
        std::sort(out.begin(), out.end(), [](Candidate const& a, Candidate const& b) {
            return a.rect.getMinX() < b.rect.getMinX();
        });
    }

    // Saves and restores the "used" flags of an object around a call, so the
    // fake player can never use up an orb or pad for the real one.
    struct ActivationSnapshot {
        GameObject* obj;
        bool isActivated;
        bool enhanced;
        bool activated, byP1, byP2;

        explicit ActivationSnapshot(GameObject* o) : obj(o) {
            isActivated = o->m_isActivated;
            auto e = typeinfo_cast<EnhancedGameObject*>(o);
            enhanced = e != nullptr;
            if (e) {
                activated = e->m_activated;
                byP1 = e->m_activatedByPlayer1;
                byP2 = e->m_activatedByPlayer2;
            }
        }
        ~ActivationSnapshot() {
            obj->m_isActivated = isActivated;
            if (enhanced) {
                auto e = static_cast<EnhancedGameObject*>(obj);
                e->m_activated = activated;
                e->m_activatedByPlayer1 = byP1;
                e->m_activatedByPlayer2 = byP2;
            }
        }
    };

    void simulate(GJBaseGameLayer* layer, PlayerObject* fake, PlayerObject* real, PlayerObject* other,
                  bool jump, std::vector<Candidate> const& candidates, float maxWidth, SimResult& out) {
        auto const& s = settings();
        out.points.clear();
        out.markers.clear();

        syncFake(fake, real);
        g_simDied = false;
        g_simActivated.clear();

        float dtUpdate = g_lastUpdateDt > 0.f ? g_lastUpdateDt : 0.25f;
        float dtCollide = g_lastCollisionDt > 0.f ? g_lastCollisionDt : dtUpdate;
        double stepSeconds = g_stepSeconds > 0.0 ? g_stepSeconds : 1.0 / 240.0;
        int windowSteps = static_cast<int>(std::ceil(s.bufferWindow / stepSeconds));
        int tapSteps = std::max(1, static_cast<int>(std::lround(s.tapLength / stepSeconds)));

        bool held = isHolding(real);
        bool freshPress = jump && !held; // the prediction presses at step 0
        bool pressed = false;       // the fake holds a press made by this simulation
        int releaseStep = -1;       // step at which the fake lets go (-1 = never / already released)
        int releasedAt = -1;        // step at which the fake actually let go
        bool pressUnused = false;   // the press has not done anything yet (may still hit an orb)

        if (jump) {
            if (!held) {
                pressUnused = isGroundMode(fake) && !fake->m_isOnGround;
                fake->pushButton(PlayerButton::Jump);
                pressed = true;
                if (!s.jumpHold) releaseStep = tapSteps;
            }
            else {
                pressed = true;
                pressUnused = holdIsUnused(real);
            }
        }
        else if (held) {
            fake->releaseButton(PlayerButton::Jump);
            releasedAt = 0;
        }

        std::unordered_set<GameObject*> handled;
        CCPoint start = fake->getPosition();
        out.points.push_back(start);
        bool wasOnGround = fake->m_isOnGround;

        for (int step = 1; step <= s.predictionSteps; step++) {
            if (pressed && releaseStep == step) {
                fake->releaseButton(PlayerButton::Jump);
                pressed = false;
                releasedAt = step;
            }
            bool holdingNow = pressed;

            fake->update(dtUpdate);
            if (g_simDied || fake->m_isDead) {
                out.markers.push_back({fake->getPosition(), Mark::Death});
                break;
            }

            simResetCollisionLog(fake);
            simPreCollision(fake);

            CCRect playerRect = fake->getObjectRect();
            CCRect probe = playerRect;
            probe.origin.x -= 2.f;
            probe.origin.y -= 2.f;
            probe.size.width += 4.f;
            probe.size.height += 4.f;

            bool stop = false;
            bool died = false;

            // candidates are sorted by left edge; only look at the ones that can reach the player
            float fromX = probe.getMinX() - maxWidth;
            auto it = std::lower_bound(candidates.begin(), candidates.end(), fromX,
                [](Candidate const& c, float x) { return c.rect.getMinX() < x; });

            for (; it != candidates.end() && !stop && !died; ++it) {
                auto const& c = *it;
                if (c.rect.getMinX() > probe.getMaxX()) break;
                if (!c.rect.intersectsRect(probe)) continue;
                // circles (orbs, saws) get an exact test below; everything else must overlap the hitbox
                if (c.radius <= 0.f && !c.rect.intersectsRect(playerRect)) continue;

                auto obj = c.obj;
                CCPoint objPos = obj->getPosition();

                // special blocks and speed portals, by object ID
                switch (c.id) {
                    case ids::DBlock:
                        fake->m_stateDartSlide = 2;
                        if (handled.insert(obj).second) out.markers.push_back({objPos, Mark::DBlock});
                        continue;
                    case ids::JBlock:
                        fake->m_stateNoAutoJump = 2;
                        if (handled.insert(obj).second) out.markers.push_back({objPos, Mark::JBlock});
                        continue;
                    case ids::SBlock:
                        if (fake->m_isDashing) {
                            fake->stopDashing();
                            fake->m_jumpBuffered = false;
                        }
                        if (handled.insert(obj).second) out.markers.push_back({objPos, Mark::SBlock});
                        continue;
                    case ids::HBlock:
                        fake->m_stateHitHead = 2;
                        if (handled.insert(obj).second) out.markers.push_back({objPos, Mark::HBlock});
                        continue;
                    case ids::GravityFlipBlock:
                        fake->m_stateFlipGravity = 2;
                        continue;
                    case ids::SlowSpeedPortal:
                    case ids::NormalSpeedPortal:
                    case ids::FastSpeedPortal:
                    case ids::FasterSpeedPortal:
                    case ids::FastestSpeedPortal: {
                        if (!handled.insert(obj).second) continue;
                        float speed = 0.9f;
                        if (c.id == ids::SlowSpeedPortal) speed = 0.7f;
                        else if (c.id == ids::FastSpeedPortal) speed = 1.1f;
                        else if (c.id == ids::FasterSpeedPortal) speed = 1.3f;
                        else if (c.id == ids::FastestSpeedPortal) speed = 1.6f;
                        fake->m_playerSpeed = speed;
                        fake->m_playerSpeedAC = speed;
                        continue;
                    }
                    default: break;
                }

                switch (c.type) {
                    case GameObjectType::Solid:
                    case GameObjectType::Breakable: {
                        fake->collidedWithObject(dtCollide, obj, CCRect(0.f, 0.f, 0.f, 0.f), false);
                        break;
                    }
                    case GameObjectType::Slope: {
                        if (obj->m_slopeIsHazard) {
                            if (c.rect.intersectsRect(playerRect)) died = true;
                        }
                        else if (!fake->m_isSideways) {
                            fake->collidedWithSlopeInternal(dtCollide, obj, false);
                        }
                        break;
                    }
                    case GameObjectType::Hazard:
                    case GameObjectType::AnimatedHazard: {
                        bool hit = c.radius > 0.f
                            ? layer->playerCircleCollision(fake, obj)
                            : c.rect.intersectsRect(playerRect);
                        if (hit) died = true;
                        break;
                    }
                    case GameObjectType::YellowJumpPad:
                    case GameObjectType::PinkJumpPad:
                    case GameObjectType::RedJumpPad: {
                        if (!handled.insert(obj).second) break;
                        if (s.markers) out.markers.push_back({objPos, Mark::Pad});
                        ActivationSnapshot snap(obj);
                        fake->bumpPlayer(bumpModFor(fake, c.type), static_cast<int>(c.type), true, obj);
                        break;
                    }
                    case GameObjectType::GravityPad: {
                        if (!handled.insert(obj).second) break;
                        if (s.markers) out.markers.push_back({objPos, Mark::Pad});
                        bool flip = fake->m_isSideways ? !obj->isFacingLeft() : !obj->isFacingDown();
                        if (fake->m_isUpsideDown != flip) {
                            fake->propellPlayer(.8f, true, 10);
                            fake->flipGravity(flip, true);
                        }
                        break;
                    }
                    case GameObjectType::InverseGravityPortal:
                    case GameObjectType::NormalGravityPortal:
                    case GameObjectType::GravityTogglePortal: {
                        if (!handled.insert(obj).second) break;
                        bool flip = c.type == GameObjectType::InverseGravityPortal
                            || (c.type == GameObjectType::GravityTogglePortal && !fake->m_isUpsideDown);
                        if (fake->m_isUpsideDown != flip) fake->flipGravity(flip, true);
                        break;
                    }
                    case GameObjectType::RegularSizePortal:
                    case GameObjectType::MiniSizePortal: {
                        if (!handled.insert(obj).second) break;
                        bool mini = c.type == GameObjectType::MiniSizePortal;
                        if ((fake->m_vehicleSize < 1.f) != mini) fake->togglePlayerScale(mini, true);
                        break;
                    }
                    case GameObjectType::ShipPortal:
                    case GameObjectType::CubePortal:
                    case GameObjectType::BallPortal:
                    case GameObjectType::UfoPortal:
                    case GameObjectType::WavePortal:
                    case GameObjectType::RobotPortal:
                    case GameObjectType::SpiderPortal:
                    case GameObjectType::SwingPortal:
                    case GameObjectType::DualPortal:
                    case GameObjectType::SoloPortal:
                    case GameObjectType::TeleportPortal:
                    case GameObjectType::SpiderPad: {
                        // the line stops here: these change more than the player's movement
                        if (s.markers) out.markers.push_back({objPos, Mark::Portal});
                        stop = true;
                        break;
                    }
                    default: {
                        // rings
                        bool touching = c.radius > 0.f
                            ? layer->playerCircleCollision(fake, obj)
                            : c.rect.intersectsRect(playerRect);
                        if (!touching) break;

                        bool dash = isDashRing(c.type);
                        bool firstTouch = handled.insert(obj).second;
                        bool canMove = isMovementRing(c.type) && obj->m_objectID != ids::ToggleOrb;
                        bool jBlocked = fake->m_stateNoAutoJump > 0;

                        // vanilla: a held press that has not been used fires the orb (not inside a J block)
                        bool vanillaHold = holdingNow && !jBlocked;
                        // the mod's buffer: a released tap still fires it within the window
                        bool modBuffer = !holdingNow && releasedAt >= 0 && step - releasedAt <= windowSteps
                            && s.bufferEnabled && (dash ? s.bufferDashOrbs : s.bufferOrbs)
                            && (isGroundMode(fake) || s.bufferFlying)
                            && !(s.respectJBlocks && jBlocked);
                        // pressing while already inside an orb fires it in every mode
                        bool pressedInside = freshPress && holdingNow && step <= 2;
                        bool activate = jump && canMove && firstTouch
                            && ((pressUnused && (vanillaHold || modBuffer)) || pressedInside);

                        if (activate) {
                            bool replay = !holdingNow;
                            if (replay) fake->pushButton(PlayerButton::Jump);
                            {
                                ActivationSnapshot snap(obj);
                                fake->ringJump(static_cast<RingObject*>(obj), true);
                            }
                            if (replay) {
                                // replay the tap for as long as the original one was held
                                pressed = true;
                                releaseStep = step + tapSteps;
                            }
                            pressUnused = false;
                        }
                        if (firstTouch && s.markers) {
                            Mark kind = dash
                                ? (activate ? Mark::DashOrbUsed : Mark::DashOrb)
                                : (activate ? Mark::OrbUsed : Mark::Orb);
                            out.markers.push_back({objPos, kind});
                        }
                        break;
                    }
                }
            }

            if (!stop && !died) {
                simBounds(layer, fake, other);
                fake->postCollision(dtCollide, false);
                simUpdateStateVariables(fake);
                simUpdateJumpVariables(fake);
            }

            if (died || g_simDied || fake->m_isDead) {
                out.points.push_back(fake->getPosition());
                out.markers.push_back({fake->getPosition(), Mark::Death});
                break;
            }

            CCPoint pos = fake->getPosition();
            if (!std::isfinite(pos.x) || !std::isfinite(pos.y)) break;
            out.points.push_back(pos);

            if (fake->m_isOnGround && !wasOnGround) {
                if (s.markers) out.markers.push_back({pos, Mark::Land});
                if (isGroundMode(fake)) {
                    if (pressed) {
                        // landing while holding: the game jumps by itself
                        pressUnused = false;
                    }
                    else if (jump && pressUnused && releasedAt >= 0 && step - releasedAt <= windowSteps
                             && s.bufferEnabled && s.bufferLanding
                             && !(s.respectJBlocks && fake->m_stateNoAutoJump > 0)) {
                        // the mod's landing buffer replays the tap
                        fake->pushButton(PlayerButton::Jump);
                        pressed = true;
                        releaseStep = step + tapSteps;
                        pressUnused = false;
                    }
                }
            }
            wasOnGround = fake->m_isOnGround;

            if (stop) break;
            if (std::abs(pos.y - start.y) > 3000.f || std::abs(pos.x - start.x) > 6000.f) break;
        }
    }

    void drawPath(CCDrawNode* draw, SimResult const& result, ccColor4F color) {
        auto const& s = settings();
        float radius = std::max(0.25f, s.lineWidth * 0.5f);
        auto const& pts = result.points;
        if (pts.size() >= 2) {
            CCPoint last = pts[0];
            for (size_t i = 1; i < pts.size(); i++) {
                // skip tiny segments to keep the vertex count low
                if (i + 1 < pts.size() && ccpDistanceSQ(last, pts[i]) < 4.f) continue;
                draw->drawSegment(last, pts[i], radius, color);
                last = pts[i];
            }
        }

        if (!s.markers) return;
        ccColor4F clear = {0.f, 0.f, 0.f, 0.f};
        for (auto const& m : result.markers) {
            switch (m.kind) {
                case Mark::Orb:
                    draw->drawCircle(m.pos, 14.f, clear, 1.f, {0.4f, 0.9f, 1.f, 0.9f}, 24);
                    break;
                case Mark::OrbUsed:
                    draw->drawCircle(m.pos, 14.f, {0.4f, 0.9f, 1.f, 0.25f}, 1.5f, {0.4f, 0.9f, 1.f, 1.f}, 24);
                    break;
                case Mark::DashOrb:
                    draw->drawCircle(m.pos, 14.f, clear, 1.f, {1.f, 0.4f, 1.f, 0.9f}, 24);
                    break;
                case Mark::DashOrbUsed:
                    draw->drawCircle(m.pos, 14.f, {1.f, 0.4f, 1.f, 0.25f}, 1.5f, {1.f, 0.4f, 1.f, 1.f}, 24);
                    break;
                case Mark::Pad:
                    draw->drawDot(m.pos, 4.f, {1.f, 0.95f, 0.3f, 0.9f});
                    break;
                case Mark::Portal:
                    draw->drawSegment(m.pos + CCPoint {0.f, -20.f}, m.pos + CCPoint {0.f, 20.f}, 1.5f, {1.f, 1.f, 1.f, 0.8f});
                    break;
                case Mark::DBlock:
                case Mark::JBlock:
                case Mark::SBlock:
                case Mark::HBlock: {
                    ccColor4F col = m.kind == Mark::DBlock ? ccColor4F {0.7f, 0.4f, 1.f, 0.9f}
                        : m.kind == Mark::JBlock ? ccColor4F {0.3f, 0.6f, 1.f, 0.9f}
                        : m.kind == Mark::SBlock ? ccColor4F {1.f, 0.6f, 0.2f, 0.9f}
                        : ccColor4F {0.4f, 1.f, 0.6f, 0.9f};
                    draw->drawRect(m.pos - CCPoint {7.f, 7.f}, m.pos + CCPoint {7.f, 7.f}, clear, 1.5f, col);
                    break;
                }
                case Mark::Land:
                    draw->drawDot(m.pos, 2.5f, {1.f, 1.f, 1.f, 0.9f});
                    break;
                case Mark::Death: {
                    ccColor4F red = {1.f, 0.2f, 0.2f, 1.f};
                    draw->drawSegment(m.pos + CCPoint {-7.f, -7.f}, m.pos + CCPoint {7.f, 7.f}, 1.5f, red);
                    draw->drawSegment(m.pos + CCPoint {-7.f, 7.f}, m.pos + CCPoint {7.f, -7.f}, 1.5f, red);
                    break;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Side-effect guards. Each one only changes behavior for the fake players or
// while a simulation is running; real gameplay goes straight to the original.
// ---------------------------------------------------------------------------

class $modify(BIPredPlayer, PlayerObject) {
    void update(float dt) {
        if (!g_simulating && !isFake(this) && this->isVanillaPlayer()) g_lastUpdateDt = dt;
        PlayerObject::update(dt);
    }

    void incrementJumps() {
        if (isFake(this)) return;
        PlayerObject::incrementJumps();
    }

    void tryPlaceCheckpoint() {
        if (isFake(this)) return;
        PlayerObject::tryPlaceCheckpoint();
    }

    void playerDestroyed(bool noEffects) {
        if (isFake(this)) {
            g_simDied = true;
            return;
        }
        PlayerObject::playerDestroyed(noEffects);
    }

    void spawnCircle() {
        if (isFake(this)) return;
        PlayerObject::spawnCircle();
    }

    void spawnPortalCircle(ccColor3B color, float startRadius) {
        if (isFake(this)) return;
        PlayerObject::spawnPortalCircle(color, startRadius);
    }

    void spawnScaleCircle() {
        if (isFake(this)) return;
        PlayerObject::spawnScaleCircle();
    }

    void spawnDualCircle() {
        if (isFake(this)) return;
        PlayerObject::spawnDualCircle();
    }

    void playSpiderDashEffect(CCPoint from, CCPoint to) {
        if (isFake(this)) return;
        PlayerObject::playSpiderDashEffect(from, to);
    }

    void playBumpEffect(int objectType, GameObject* object) {
        if (isFake(this)) return;
        PlayerObject::playBumpEffect(objectType, object);
    }
};

class $modify(BIPredLayer, GJBaseGameLayer) {
    int checkCollisions(PlayerObject* player, float dt, bool ignoreDamage) {
        if (!g_simulating && player && !isFake(player)) g_lastCollisionDt = dt;
        return GJBaseGameLayer::checkCollisions(player, dt, ignoreDamage);
    }

    void gameEventTriggered(GJGameEvent event, int material, int playerID) {
        if (g_simulating) return;
        GJBaseGameLayer::gameEventTriggered(event, material, playerID);
    }

    void flipGravity(PlayerObject* player, bool flip, bool noEffects) {
        if (g_simulating || isFake(player)) {
            static bool s_inside = false;
            if (player && !s_inside) {
                s_inside = true;
                player->flipGravity(flip, true);
                s_inside = false;
            }
            return;
        }
        GJBaseGameLayer::flipGravity(player, flip, noEffects);
    }

    void teleportPlayer(TeleportPortalObject* portal, PlayerObject* player) {
        if (g_simulating || isFake(player)) return;
        GJBaseGameLayer::teleportPlayer(portal, player);
    }
};

class $modify(BIEnhanced, EnhancedGameObject) {
    void activatedByPlayer(PlayerObject* player) {
        if (g_simulating || isFake(player)) {
            g_simActivated.insert(this);
            return;
        }
        EnhancedGameObject::activatedByPlayer(player);
    }

    bool hasBeenActivatedByPlayer(PlayerObject* player) {
        if (g_simulating || isFake(player)) return g_simActivated.contains(this);
        return EnhancedGameObject::hasBeenActivatedByPlayer(player);
    }
};

class $modify(BIRing, RingObject) {
    void spawnCircle() {
        if (g_simulating) return;
        RingObject::spawnCircle();
    }

    void triggerActivated(float xPosition) {
        if (g_simulating) return;
        RingObject::triggerActivated(xPosition);
    }

    void powerOnObject(int state) {
        if (g_simulating) return;
        RingObject::powerOnObject(state);
    }
};

class $modify(BIObject, GameObject) {
    void playShineEffect() {
        if (g_simulating) return;
        GameObject::playShineEffect();
    }
};

// ---------------------------------------------------------------------------
// Per-level state and drawing.
// ---------------------------------------------------------------------------

class $modify(BIPlayLayer, PlayLayer) {
    struct Fields {
        Ref<CCLayer> dummyLayer = nullptr;
        Ref<PlayerObject> fakes[2] = {nullptr, nullptr};
        Ref<CCDrawNode> draw = nullptr;
        float sectionWidth = 0.f;
        int measureTries = 0;
        std::vector<Candidate> candidates;
        SimResult result;

        // Destroy the fake players while they are still known as fakes,
        // so the hooks keep ignoring them during their destructors.
        void releaseFakes() {
            if (dummyLayer) dummyLayer->removeAllChildren();
            fakes[0] = nullptr;
            fakes[1] = nullptr;
            dummyLayer = nullptr;
            g_fakes[0] = nullptr;
            g_fakes[1] = nullptr;
        }

        ~Fields() {
            releaseFakes();
        }
    };

    PlayerObject* fakeFor(int index) {
        auto fields = m_fields.self();
        if (!fields->dummyLayer) {
            // never added to the scene, so nothing the fake players create is ever drawn
            fields->dummyLayer = CCLayer::create();
        }
        if (!fields->fakes[index]) {
            SimGuard guard;
            auto player = PlayerObject::create(1, 1, this, fields->dummyLayer, true);
            if (!player) return nullptr;
            player->setVisible(false);
            fields->dummyLayer->addChild(player);
            fields->fakes[index] = player;
            g_fakes[index] = player;
        }
        return fields->fakes[index];
    }

    CCDrawNode* drawNode() {
        auto fields = m_fields.self();
        if (!fields->draw && m_objectLayer) {
            auto node = CCDrawNode::create();
            node->setZOrder(9999);
            m_objectLayer->addChild(node);
            fields->draw = node;
        }
        return fields->draw;
    }

    void updatePrediction() {
        auto const& s = settings();
        auto draw = drawNode();
        if (!draw) return;
        draw->clear();

        PlayerObject* reals[2] = {m_player1, m_gameState.m_isDualMode ? m_player2 : nullptr};

        bool predict = (s.jumpPrediction || s.fallPrediction)
            && (!s.practiceOnly || m_isPracticeMode)
            && !m_hasCompletedLevel;

        if (predict) {
            auto fields = m_fields.self();
            if (fields->sectionWidth <= 0.f && fields->measureTries < 5) {
                fields->measureTries++;
                fields->sectionWidth = measureSectionWidth(this);
            }
            float sectionWidth = fields->sectionWidth > 0.f ? fields->sectionWidth : 100.f;

            for (int i = 0; i < 2; i++) {
                auto real = reals[i];
                if (!real || real->m_isDead || !real->isVisible()) continue;
                auto fake = fakeFor(i);
                if (!fake) continue;

                SimGuard guard;

                // generous reach: fastest speed with dash orbs and pads
                float reach = static_cast<float>(s.predictionSteps) * 6.f + 120.f;
                float x = real->getPositionX();
                float maxWidth = 0.f;
                collectCandidates(this, sectionWidth, x - reach, x + reach, fields->candidates, maxWidth);

                PlayerObject* other = i == 0 ? m_player2 : m_player1;

                if (s.fallPrediction) {
                    simulate(this, fake, real, other, false, fields->candidates, maxWidth, fields->result);
                    drawPath(draw, fields->result, s.fallColor);
                }
                if (s.jumpPrediction) {
                    simulate(this, fake, real, other, true, fields->candidates, maxWidth, fields->result);
                    drawPath(draw, fields->result, s.jumpColor);
                }
            }
        }

        if (s.bufferEnabled && s.bufferIndicator) {
            for (auto real : reals) {
                if (real && hasSavedTap(real)) {
                    float r = 20.f * std::max(0.6f, real->m_vehicleSize);
                    draw->drawCircle(real->getPosition(), r, {1.f, 0.9f, 0.2f, 0.15f}, 1.5f, {1.f, 0.9f, 0.2f, 0.9f}, 24);
                }
            }
        }
    }

    void postUpdate(float dt) {
        PlayLayer::postUpdate(dt);
        this->updatePrediction();
    }

    void destroyPlayer(PlayerObject* player, GameObject* object) {
        if (g_simulating || isFake(player)) {
            g_simDied = true;
            return;
        }
        PlayLayer::destroyPlayer(player, object);
    }

    void resetLevel() {
        PlayLayer::resetLevel();
        resetBuffer(m_player1);
        resetBuffer(m_player2);
        if (m_fields->draw) m_fields->draw->clear();
    }

    void onQuit() {
        m_fields->releaseFakes();
        PlayLayer::onQuit();
    }
};
