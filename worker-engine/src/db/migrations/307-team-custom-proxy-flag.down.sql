UPDATE teams SET feature_flags = feature_flags - 'custom_proxy' WHERE feature_flags ? 'custom_proxy';
