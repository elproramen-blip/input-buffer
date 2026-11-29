#include "Shared.hpp"

static BufferSettings s_settings;

BufferSettings const& settings() {
    return s_settings;
}

static ccColor4F toColor4F(ccColor4B c) {
    return {c.r / 255.f, c.g / 255.f, c.b / 255.f, c.a / 255.f};
}

static void reloadSettings() {
    auto mod = Mod::get();
    auto& s = s_settings;

    s.bufferEnabled = mod->getSettingValue<bool>("buffer-enabled");
    s.bufferWindow = static_cast<double>(mod->getSettingValue<int64_t>("buffer-window")) / 1000.0;
    s.bufferOrbs = mod->getSettingValue<bool>("buffer-orbs");
    s.bufferDashOrbs = mod->getSettingValue<bool>("buffer-dash-orbs");
    s.bufferLanding = mod->getSettingValue<bool>("buffer-landing");
    s.bufferFlying = mod->getSettingValue<bool>("buffer-flying");
    s.respectJBlocks = mod->getSettingValue<bool>("respect-j-blocks");
    s.bufferIndicator = mod->getSettingValue<bool>("buffer-indicator");

    s.jumpPrediction = mod->getSettingValue<bool>("jump-prediction");
    s.fallPrediction = mod->getSettingValue<bool>("fall-prediction");
    s.jumpHold = mod->getSettingValue<std::string>("jump-input") == "Hold";
    s.tapLength = static_cast<double>(mod->getSettingValue<int64_t>("tap-length")) / 1000.0;
    s.predictionSteps = static_cast<int>(std::clamp<int64_t>(mod->getSettingValue<int64_t>("prediction-length"), 30, 720));
    s.markers = mod->getSettingValue<bool>("prediction-markers");
    s.practiceOnly = mod->getSettingValue<bool>("practice-only");
    s.lineWidth = static_cast<float>(mod->getSettingValue<double>("line-width"));
    s.jumpColor = toColor4F(mod->getSettingValue<ccColor4B>("jump-color"));
    s.fallColor = toColor4F(mod->getSettingValue<ccColor4B>("fall-color"));
}

$on_mod(Loaded) {
    reloadSettings();
    listenForAllSettingChanges([](std::string_view, std::shared_ptr<SettingV3>) {
        reloadSettings();
    });
}
