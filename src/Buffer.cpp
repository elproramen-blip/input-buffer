// Input buffer: a tap that did nothing (pressed and released in mid-air) is saved
// for a short window. If the player touches an orb or lands inside that window,
// the tap is replayed through the game's own button handling, held for as long
// as the original tap was.

#include "Shared.hpp"

#include <Geode/modify/PlayerObject.hpp>
#include <Geode/modify/GJBaseGameLayer.hpp>

namespace bi {
    double g_clock = 0.0;
    long long g_step = 0;
    double g_stepSeconds = 1.0 / 240.0;
}

using namespace bi;

namespace {
    struct TapState {
        // real button state
        bool realHeld = false;
        double pressTime = 0.0;
        // the current real press started in the air, so on its own it does nothing
        bool candidate = false;
        // the current real press already did something (orb, landing jump...)
        bool consumed = false;

        // saved tap waiting to be replayed
        bool pending = false;
        double releaseTime = 0.0;
        double holdDuration = 0.0;

        // replayed tap currently held by the mod
        bool syntheticHeld = false;
        double syntheticReleaseAt = 0.0;

        // last orb the player was inside of
        long long ringTouchStep = -100;
        GameObjectType ringTouchType = GameObjectType::Solid;
    };

    // Set while the mod itself presses or releases, so the hooks don't record it as a real input.
    bool s_internalInput = false;

    void pressInternal(PlayerObject* p) {
        s_internalInput = true;
        p->pushButton(PlayerButton::Jump);
        s_internalInput = false;
    }

    void releaseInternal(PlayerObject* p) {
        s_internalInput = true;
        p->releaseButton(PlayerButton::Jump);
        s_internalInput = false;
    }

    bool isRealPlayer(PlayerObject* p) {
        return p && !g_simulating && !isFake(p) && p->isVanillaPlayer();
    }

    bool touchingRingRecently(TapState const& t) {
        // playerTouchedRing runs during the previous step's collision pass
        return g_step - t.ringTouchStep <= 2;
    }
}

class $modify(BIPlayer, PlayerObject) {
    struct Fields {
        TapState tap;
    };

    bool pushButton(PlayerButton button) {
        if (button != PlayerButton::Jump || s_internalInput || !isRealPlayer(this)) {
            return PlayerObject::pushButton(button);
        }

        auto const& s = settings();
        auto& t = m_fields->tap;

        t.realHeld = true;
        t.pending = false;        // a new real tap replaces any saved one
        t.syntheticHeld = false;  // and takes over a replayed hold
        t.pressTime = g_clock;
        t.consumed = false;

        bool modeAllowed = isGroundMode(this) || s.bufferFlying;
        t.candidate = s.bufferEnabled && modeAllowed && !m_isOnGround && !m_isDead && !touchingRingRecently(t);

        return PlayerObject::pushButton(button);
    }

    bool releaseButton(PlayerButton button) {
        if (button != PlayerButton::Jump || s_internalInput || !isRealPlayer(this)) {
            return PlayerObject::releaseButton(button);
        }

        auto& t = m_fields->tap;
        if (t.realHeld) {
            t.realHeld = false;
            if (t.candidate && !t.consumed && !m_isDead && settings().bufferEnabled) {
                t.pending = true;
                t.releaseTime = g_clock;
                t.holdDuration = std::max(0.0, g_clock - t.pressTime);
            }
        }
        t.candidate = false;
        return PlayerObject::releaseButton(button);
    }

    void ringJump(RingObject* ring, bool skipCheck) {
        PlayerObject::ringJump(ring, skipCheck);
        if (isRealPlayer(this)) {
            auto& t = m_fields->tap;
            t.consumed = true;
            t.pending = false;
        }
    }
};

namespace {
    TapState& tapOf(PlayerObject* p) {
        return static_cast<BIPlayer*>(p)->m_fields->tap;
    }

    // Runs at the start of every physics step, before the game reads input.
    void tickBuffer(PlayerObject* p) {
        if (!isRealPlayer(p)) return;
        auto const& s = settings();
        auto& t = tapOf(p);

        // finish a replayed tap
        if (t.syntheticHeld && g_clock >= t.syntheticReleaseAt) {
            t.syntheticHeld = false;
            if (!t.realHeld) releaseInternal(p);
        }

        if (!t.pending) return;

        if (!s.bufferEnabled || p->m_isDead || g_clock - t.releaseTime > s.bufferWindow) {
            t.pending = false;
            return;
        }

        // J block ("stop jump buffer"): the level asks for no buffering here
        if (s.respectJBlocks && p->m_stateNoAutoJump > 0) return;

        bool ground = isGroundMode(p);
        bool fire = false;

        if (touchingRingRecently(t) && (ground || s.bufferFlying)) {
            fire = isDashRing(t.ringTouchType) ? s.bufferDashOrbs : s.bufferOrbs;
        }
        if (!fire && ground && s.bufferLanding && p->m_isOnGround) {
            fire = true;
        }
        if (!fire) return;

        // Hold the replay as long as the real tap was held: at least one full step,
        // and capped so a long early hold can't turn into an auto-jump after landing
        // (dash orbs get more room, since the dash lasts while held).
        bool dashReplay = touchingRingRecently(t) && isDashRing(t.ringTouchType);
        double maxHold = dashReplay ? 0.300 : 0.120;
        double hold = std::clamp(t.holdDuration, g_stepSeconds * 1.5, std::max(maxHold, g_stepSeconds * 1.5));

        t.pending = false;
        pressInternal(p);
        t.syntheticHeld = true;
        t.syntheticReleaseAt = g_clock + hold;
    }

    // Runs after every physics step.
    void afterStep(PlayerObject* p) {
        if (!isRealPlayer(p)) return;
        auto& t = tapOf(p);
        if (!t.realHeld) return;
        // landing while holding makes the game jump by itself, so the tap was not wasted
        if (isGroundMode(p) && p->m_isOnGround) t.consumed = true;
        // switched to a mode where buffering is off
        if (!isGroundMode(p) && !settings().bufferFlying) t.candidate = false;
    }
}

namespace bi {
    bool hasSavedTap(PlayerObject* p) {
        if (!isRealPlayer(p)) return false;
        auto& t = tapOf(p);
        return t.pending && g_clock - t.releaseTime <= settings().bufferWindow;
    }

    bool holdIsUnused(PlayerObject* p) {
        if (!isRealPlayer(p)) return false;
        auto& t = tapOf(p);
        return t.realHeld && t.candidate && !t.consumed;
    }

    void resetBuffer(PlayerObject* p) {
        if (!isRealPlayer(p)) return;
        auto& t = tapOf(p);
        bool releaseReplay = t.syntheticHeld && !t.realHeld;
        bool held = t.realHeld;
        t = TapState{};
        t.realHeld = held;
        if (releaseReplay) releaseInternal(p);
    }
}

class $modify(BIGameLayer, GJBaseGameLayer) {
    void processCommands(float dt, bool isHalfTick, bool isLastTick) {
        if (g_simulating) {
            GJBaseGameLayer::processCommands(dt, isHalfTick, isLastTick);
            return;
        }

        // The step length is either in seconds or in 1/60ths of a second
        // depending on the code path; normalise it to seconds.
        double seconds = dt <= 0.03f ? static_cast<double>(dt) : static_cast<double>(dt) / 60.0;
        if (seconds > 0.0) g_stepSeconds = seconds;
        g_clock += std::max(0.0, seconds);
        g_step++;

        bool dual = m_gameState.m_isDualMode;
        tickBuffer(m_player1);
        if (dual) tickBuffer(m_player2);

        GJBaseGameLayer::processCommands(dt, isHalfTick, isLastTick);

        afterStep(m_player1);
        if (dual) afterStep(m_player2);
    }

    void playerTouchedRing(PlayerObject* player, RingObject* ring) {
        GJBaseGameLayer::playerTouchedRing(player, ring);
        if (ring && isRealPlayer(player)) {
            auto& t = tapOf(player);
            t.ringTouchStep = g_step;
            t.ringTouchType = ring->m_objectType;
        }
    }
};
