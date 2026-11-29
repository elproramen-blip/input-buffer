#pragma once

#include <Geode/Geode.hpp>

#include <unordered_set>

using namespace geode::prelude;

// Cached copy of the mod settings. Refreshed when a setting changes, so the
// per-step hooks never touch the settings map.
struct BufferSettings {
    // buffer
    bool bufferEnabled = true;
    double bufferWindow = 0.090; // seconds
    bool bufferOrbs = true;
    bool bufferDashOrbs = true;
    bool bufferLanding = true;
    bool bufferFlying = false;
    bool respectJBlocks = true;
    bool bufferIndicator = true;

    // prediction
    bool jumpPrediction = true;
    bool fallPrediction = true;
    bool jumpHold = false;        // false = tap, true = hold
    double tapLength = 0.060;     // seconds
    int predictionSteps = 240;
    bool markers = true;
    bool practiceOnly = false;
    float lineWidth = 1.5f;
    ccColor4F jumpColor = {80 / 255.f, 1.f, 120 / 255.f, 230 / 255.f};
    ccColor4F fallColor = {1.f, 140 / 255.f, 60 / 255.f, 230 / 255.f};
};

BufferSettings const& settings();

namespace bi {
    // Seconds of game time, advanced once per physics step (pauses when the game pauses).
    extern double g_clock;
    // Number of physics steps run so far.
    extern long long g_step;
    // Length of the last physics step in seconds.
    extern double g_stepSeconds;

    // True while the prediction is stepping a fake player.
    extern bool g_simulating;
    // Set when the fake player would have died during the current simulation.
    extern bool g_simDied;
    // Objects the fake player "activated" during the current simulation.
    // Kept here instead of on the objects so the real players are never affected.
    extern std::unordered_set<GameObject*> g_simActivated;

    // dt values the game last passed for a real player (reused by the prediction).
    extern float g_lastUpdateDt;
    extern float g_lastCollisionDt;

    // The fake players used by the prediction (null when there are none).
    extern PlayerObject* g_fakes[2];

    inline bool isFake(PlayerObject* p) {
        return p && (p == g_fakes[0] || p == g_fakes[1]);
    }

    // Modes where a tap in the air does nothing on its own.
    inline bool isGroundMode(PlayerObject* p) {
        return !(p->m_isShip || p->m_isBird || p->m_isDart || p->m_isSwing);
    }

    inline bool isDashRing(GameObjectType type) {
        return type == GameObjectType::DashRing || type == GameObjectType::GravityDashRing;
    }

    // Rings whose effect is pure movement (safe to simulate, worth buffering).
    inline bool isMovementRing(GameObjectType type) {
        switch (type) {
            case GameObjectType::YellowJumpRing:
            case GameObjectType::PinkJumpRing:
            case GameObjectType::RedJumpRing:
            case GameObjectType::GravityRing:
            case GameObjectType::GreenRing:
            case GameObjectType::DropRing:
            case GameObjectType::SpiderOrb:
            case GameObjectType::DashRing:
            case GameObjectType::GravityDashRing:
                return true;
            default:
                return false;
        }
    }

    // True while a missed tap is saved for this real player (implemented in Buffer.cpp).
    bool hasSavedTap(PlayerObject* p);
    // True while the player holds a press that has not done anything yet (implemented in Buffer.cpp).
    bool holdIsUnused(PlayerObject* p);
    // Clears buffer state for a real player (implemented in Buffer.cpp).
    void resetBuffer(PlayerObject* p);
}
