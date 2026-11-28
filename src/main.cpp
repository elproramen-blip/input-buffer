#include <Geode/Geode.hpp>
#include <Geode/modify/PlayLayer.hpp>

using namespace geode::prelude;

// ---- settings helpers -------------------------------------------------------

static bool settingBool(char const* key) {
    return Mod::get()->getSettingValue<bool>(key);
}

static int settingInt(char const* key) {
    return static_cast<int>(Mod::get()->getSettingValue<int64_t>(key));
}

// ---- the mod ----------------------------------------------------------------
//
// How it works:
//   When GD is about to kill you (PlayLayer::destroyPlayer), we cancel that
//   death and press jump for you. For a few frames afterwards (the "save
//   window") further hits are also ignored so the jump has time to carry you
//   out of the hazard. If you're still dying once the window closes, you die
//   for real. A cooldown and a per-attempt cap stop it from saving you forever.

class $modify(BufferPlayLayer, PlayLayer) {
    struct Fields {
        int frame = 0;            // frames since attempt start
        int lastSaveFrame = -100000;
        int releaseP1At = -1;     // frame to release the auto-click (player 1)
        int releaseP2At = -1;     // frame to release the auto-click (player 2)
        int savesThisAttempt = 0;
        bool usedThisAttempt = false;
        bool originalTestMode = false;
    };

    bool init(GJGameLevel* level, bool useReplay, bool dontCreateObjects) {
        if (!PlayLayer::init(level, useReplay, dontCreateObjects)) return false;
        m_fields->originalTestMode = m_isTestMode;
        return true;
    }

    void resetLevel() {
        auto f = m_fields.self();
        f->frame = 0;
        f->lastSaveFrame = -100000;
        f->releaseP1At = -1;
        f->releaseP2At = -1;
        f->savesThisAttempt = 0;
        f->usedThisAttempt = false;
        m_isTestMode = f->originalTestMode;
        PlayLayer::resetLevel();
    }

    void postUpdate(float dt) {
        PlayLayer::postUpdate(dt);

        auto f = m_fields.self();
        f->frame++;

        // release auto-clicks when their hold time is up
        if (f->releaseP1At >= 0 && f->frame >= f->releaseP1At) {
            this->handleButton(false, 1, true);
            f->releaseP1At = -1;
        }
        if (f->releaseP2At >= 0 && f->frame >= f->releaseP2At) {
            this->handleButton(false, 1, false);
            f->releaseP2At = -1;
        }
    }

    void destroyPlayer(PlayerObject* player, GameObject* object) {
        // GD calls destroyPlayer with this special spike at level start as a
        // noclip check - always let it through untouched.
        if (!settingBool("enabled") || object == m_anticheatSpike || !player) {
            return PlayLayer::destroyPlayer(player, object);
        }

        auto f = m_fields.self();
        int window = settingInt("save-window");
        int cooldown = settingInt("cooldown");
        int maxSaves = settingInt("max-saves");

        // Still inside the window from a recent save: ignore the hit so the
        // jump can finish getting us out.
        if (f->frame - f->lastSaveFrame < window) {
            return;
        }

        bool cooledDown = f->frame - f->lastSaveFrame >= std::max(cooldown, window);
        bool underCap = maxSaves == 0 || f->savesThisAttempt < maxSaves;

        if (cooledDown && underCap) {
            bool isP1 = (player == m_player1);

            // release first so it counts as a fresh press even if the real
            // button is already held, then press
            this->handleButton(false, 1, isP1);
            this->handleButton(true, 1, isP1);

            int releaseAt = f->frame + settingInt("hold-frames");
            if (isP1) f->releaseP1At = releaseAt;
            else      f->releaseP2At = releaseAt;

            f->lastSaveFrame = f->frame;
            f->savesThisAttempt++;
            f->usedThisAttempt = true;
            return; // death cancelled
        }

        // Couldn't save: real death. Block progress saving if we helped.
        if (f->usedThisAttempt && settingBool("safe-mode")) {
            m_isTestMode = true;
        }
        PlayLayer::destroyPlayer(player, object);
    }

    void levelComplete() {
        if (m_fields->usedThisAttempt && settingBool("safe-mode")) {
            m_isTestMode = true; // completion won't be saved
        }
        PlayLayer::levelComplete();
    }
};
