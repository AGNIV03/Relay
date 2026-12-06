import 'package:flutter/widgets.dart';

/// Whether the app's UI is visible right now. Screens that poll the server for
/// freshness (playlists, friend activity) skip their tick while it isn't: the
/// phone is locked or in another app, or the desktop window is hidden to the
/// tray. Playback and Android Auto don't depend on those polls.
bool get appInForeground {
  final s = WidgetsBinding.instance.lifecycleState;
  return s == null || s == AppLifecycleState.resumed || s == AppLifecycleState.inactive;
}
