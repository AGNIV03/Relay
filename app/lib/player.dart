import 'dart:async';
import 'dart:convert';
import 'dart:io' show Platform;
import 'dart:math' as math;
import 'package:flutter/foundation.dart';
import 'package:just_audio/just_audio.dart';
import 'package:just_audio_background/just_audio_background.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'api.dart';
import 'auto_browse.dart';
import 'cast/cast_controller.dart';
import 'cast/cast_discovery.dart';
import 'cast/cast_format.dart';
import 'crossfade_overlap.dart';
import 'downloads.dart';
import 'loudness.dart';
import 'models.dart';
import 'settings.dart';

/// Wraps a just_audio [AudioPlayer]: queue, playback state, lyrics, resume-on-
/// reopen persistence, and a stall watchdog that auto-recovers if a stream
/// silently stops (mitigates the mid-track cutout some networks/proxies cause).
class PlayerModel extends ChangeNotifier {
  final Api api;
  final DownloadManager downloads;
  // Tuned buffering: start playback sooner (lower bufferForPlayback) so the gap
  // between tracks and on first play is shorter, while keeping a healthy buffer to
  // ride out network jitter. androidLoadControl applies on Android (ExoPlayer);
  // desktop media_kit ignores it and uses its own buffer + playlist prefetch
  // (enabled in main.dart).
  final AudioPlayer _player = AudioPlayer(
    audioLoadConfiguration: const AudioLoadConfiguration(
      androidLoadControl: AndroidLoadControl(
        minBufferDuration: Duration(seconds: 20),
        maxBufferDuration: Duration(seconds: 60),
        bufferForPlaybackDuration: Duration(milliseconds: 1200),
        bufferForPlaybackAfterRebufferDuration: Duration(seconds: 3),
      ),
    ),
  );

  List<Track> _queue = [];
  ConcatenatingAudioSource? _source; // kept so we can add/insert into the queue
  int _index = 0;
  // The playlist this queue was started from (null if not from a playlist), sent
  // on scrobble so Recently Played can group by playlist.
  String? _playlistContext;
  bool _shuffle = false;
  // Two-layer queue (Spotify-style). The audio engine plays one flat list
  // (_queue); _userQ[i] marks whether _queue[i] is a USER-queued item — added via
  // "Play next" / "Add to queue" (true) — or part of the CONTEXT you started from,
  // i.e. the playlist/album/songs list (false). User-queue items sit right after
  // the current track and play before the context resumes. The flag travels with
  // its entry through every insert/remove, so the two sections stay correct with
  // no duplicates. _contextOriginal keeps the context's unshuffled order so
  // turning shuffle off can restore it.
  final List<bool> _userQ = [];
  List<Track> _contextOriginal = [];
  bool _scrobbled = false;
  Lyrics? _lyrics;
  String? _lyricsForId; // track whose lyrics are currently loaded
  Timer? _watchdog;
  Timer? _saveTimer;
  Timer? _heartbeat;
  Timer? _chorusTick; // host: periodic truth broadcast so members never drift
  Duration _lastPos = Duration.zero;
  int _frozenTicks = 0;
  bool _recovering = false;
  bool _restored = false; // restoreSession() runs once (constructor + UI both call it)

  // ---- Listen along ----
  // The follower plays the host's music on THEIR OWN device, kept in sync.
  String? listenHostId;
  String? listenHostName;
  bool _listenLooping = false;
  int _listenGen = 0; // bumps per follow session, so a stale poll loop exits
  int _listenVersion = 0;
  List<Track> _savedQueue = [];
  int _savedIndex = 0;
  bool _restoreAfterCurrent = false;

  // ---- Chorus (collaborative listening) ----
  // Audio plays ONLY on the host's device. Members are remote controls: their
  // local player stays silent and their UI mirrors the host's playback
  // (extrapolated from positionMs/serverNow). Only the host writes the
  // authoritative state; members enqueue commands the host applies + re-broadcasts.
  ChorusState? chorus;
  bool _chorusLooping = false; // long-poll loop running
  int _chorusGen = 0; // bumps per loop, so a stale loop (leave + rejoin) exits
  int _chorusVersion = 0; // long-poll cursor
  bool _applyingChorus = false; // guard while the host applies remote commands
  bool _lastHostPlaying = false; // last broadcast play state (host)
  // Member-side position extrapolation (no local audio to read from).
  int _memberPosBaseMs = 0;
  int _memberPosBaseAt = 0;
  Timer? _memberTicker;

  bool get inChorus => chorus != null;
  bool get isChorusHost => chorus?.isHost ?? false;
  // An *approved* member acting as a silent remote (pending requests don't count).
  bool get isChorusMember => chorus != null && !chorus!.isHost && !chorus!.isPending;

  static const _kSession = 'last_session';
  static const _kVolume = 'player_volume';

  final AppSettings _settings = AppSettings.instance;

  // ---- Volume: user volume x loudness normalization x fade ----
  // The slider shows / stores the USER volume; the engine gets
  // user x normalization factor x fade gain (never louder than the user volume).
  double _userVolume = 1.0;
  double _fadeGain = 1.0; // 0..1 from the fade-out / fade-in envelope
  double _lastApplied = -1;
  Timer? _fadeTimer;
  int? _fadeInStartMs; // wall clock when the current fade-in began

  // ---- Autoplay ----
  // Tracks appended by autoplay (radio) when the queue ran out. Identity set: the
  // flag travels with the Track object through every insert / move / reshuffle.
  final Set<Track> _autoItems = Set.identity();
  bool _autoplayFetching = false;
  bool _lastAutoplaySetting = true;
  bool _lastNormalize = true;

  // ---- Scrobble completion (one per play) ----
  DateTime? _playStartedAt;
  int _listenedMs = 0;
  bool _completeSent = false;
  Duration _lastTickPos = Duration.zero;

  // ---- Media-token recovery ----
  int _lastAuthRecoveryMs = 0;

  // ---- Chromecast ----
  final CastController cast = CastController();
  Timer? _castTicker;
  bool get casting => cast.active;
  // Local engine index seen while casting (to spot notification next/prev taps).
  int? _castLocalIdx;
  String? get castDeviceName => cast.device?.name;

  PlayerModel(this.api, this.downloads) {
    _player.currentIndexStream.listen((i) {
      if (_previewing) return; // Rewind preview owns the engine; _index is the saved queue's
      if (casting) {
        // The receiver drives the index while casting and nothing in the app moves
        // the paused local engine, so a local index change here can only be the
        // notification / lock-screen next or previous button: forward it to the
        // receiver (cast-aware next()/previous()) instead of dropping it.
        final prev = _castLocalIdx;
        _castLocalIdx = i;
        if (prev != null && i != null && i != prev) {
          final n = _queue.length;
          final forward = i == prev + 1 || (n > 1 && prev == n - 1 && i == 0);
          forward ? next() : previous();
        }
        return;
      }
      _castLocalIdx = null;
      if (i != null && i != _index) {
        _index = i;
        _onTrackStarted();
        // Host: push natural track advances (song ended → next) so members follow.
        if (isChorusHost && !_applyingChorus) _broadcastChorus();
        notifyListeners();
      }
    });
    _player.playerStateStream.listen((st) {
      if (_previewing) {
        notifyListeners();
        return;
      }
      // Casting: lock-screen / notification controls act on the local engine;
      // never let it play alongside the receiver, hand the intent over instead.
      if (casting && st.playing) {
        _player.pause();
        if (!cast.playing) cast.play();
        return;
      }
      // A chorus member is a silent remote: a headset / notification "play"
      // must not start local audio next to the host's.
      if (isChorusMember && st.playing) {
        _player.pause();
        return;
      }
      _updateFadeTimer();
      // A restored session resumed on its last track: start fetching autoplay.
      if (st.playing) unawaited(_maybeAutoplay());
      _saveSession();
      _postActivity();
      // Host: broadcast play/pause transitions (covers OS / lock-screen controls).
      if (isChorusHost && !_applyingChorus && st.playing != _lastHostPlaying) {
        _lastHostPlaying = st.playing;
        _broadcastChorus();
      }
      notifyListeners();
    });
    _player.processingStateStream.listen((st) {
      if (_previewing || st != ProcessingState.completed) return;
      // A stopped listen-along session finishes the current song then returns to
      // the user's own queue.
      if (_restoreAfterCurrent) {
        _restoreAfterCurrent = false;
        if (_savedQueue.isNotEmpty) playQueue(_savedQueue, start: _savedIndex);
        return;
      }
      // Genuine end of the queue (repeat off): finish, stop, and clear the
      // now-playing controls entirely instead of freezing at the last second.
      if (!isChorusMember) _clearPlayback();
    });
    _player.positionStream.listen((pos) {
      if (casting) return; // the cast ticker feeds the play head while casting
      _onPlayhead(pos, playing: _player.playing);
    });
    // Surface playback errors (codec/network/auth) instead of silently failing.
    _player.playbackEventStream.listen(
      (_) {},
      onError: (Object e, StackTrace st) {
        // Not the raw error text: on desktop it can hold the stream URL (token).
        debugPrint('player playback error: ${e.runtimeType}');
        _onPlaybackError(e);
      },
    );
    // Settings: autoplay toggles add / drop radio tracks; normalize and fade
    // re-apply the volume immediately.
    _lastAutoplaySetting = _settings.autoplay;
    _lastNormalize = _settings.normalize;
    _settings.addListener(_onSettingsChanged);
    _loadVolume();
    // Chromecast callbacks (receiver-driven track changes, queue end, loss).
    cast.onTrackChanged = _onCastTrackChanged;
    cast.onQueueFinished = _onCastQueueFinished;
    cast.onLost = _onCastLost;
    // Normalization while casting: the receiver's stream volume per track.
    cast.gainFor = (id) {
      for (final t in _queue) {
        if (t.id == id) return _normFactor(t);
      }
      return 1.0;
    };
    cast.addListener(notifyListeners);
    // Stall watchdog: if we're "playing" but the position hasn't advanced and
    // we're not legitimately buffering, the stream likely dropped — reload it.
    _watchdog = Timer.periodic(const Duration(seconds: 4), (_) => _checkStall());
    // Persist position periodically so "resume where you left off" is accurate.
    // Only while something plays: pausing already saves (player-state listener).
    _saveTimer = Timer.periodic(const Duration(seconds: 5), (_) {
      if (_player.playing || (casting && cast.playing)) _saveSession();
    });
    // Broadcast presence (for the friends panel) periodically.
    _heartbeat = Timer.periodic(const Duration(seconds: 12), (_) {
      if (!api.isLoggedIn) return; // signed out: nothing to report or renew
      _postActivity();
      // Cheap no-op while the media token is fresh; renews it when < 1 day left.
      unawaited(api.ensureMediaToken());
    });
    // Host: low-frequency truth broadcast so members re-base position (no drift),
    // on top of the instant broadcasts on every control event.
    _chorusTick = Timer.periodic(const Duration(seconds: 5), (_) {
      if (isChorusHost && !_applyingChorus) _broadcastChorus();
    });
    // Android Auto / media-browser: expose a browsable library + handle taps.
    if (!kIsWeb && Platform.isAndroid) {
      final browse = AutoBrowse(api);
      registerMediaBrowsing(
        getChildren: browse.getChildren,
        getMediaItem: browse.getMediaItem,
        playFromMediaId: playFromMediaId,
        search: browse.searchItems,
        // Resume-card play on a restored session: load + play from the saved
        // position (this lazily creates the platform player, after which the
        // normal handler owns playback).
        resume: () => _player.play(),
      );
    }
    // Session revoked server-side: stop audio + wipe the queue, exactly like a
    // manual sign-out, so nothing keeps playing behind the login screen.
    api.sessionRevoked.addListener(() => signOutReset());
    // Restore the last session on startup so a cold Android Auto launch shows the
    // last-played song + position (paused) without opening the app first.
    restoreSession();
  }

  /// Play an item chosen from a media browser (e.g. Android Auto): loads the
  /// whole context list and starts at the tapped track.
  Future<void> playFromMediaId(String mediaId) async {
    final browse = AutoBrowse(api);
    final res = await browse.resolvePlay(mediaId);
    if (res == null) return;
    await playQueue(res.tracks, start: res.index);
  }

  void _postActivity() {
    if (_previewing) return; // don't broadcast Rewind previews to friends
    api
        .postActivity(
          trackId: current?.id,
          positionMs: position.inMilliseconds,
          // Server-clock time at which that position was true (null until synced).
          atServerMs: api.serverNowEstimate,
          playing: playing,
          listeningTo: listenHostId, // host we're listening-along to (or null)
        )
        .catchError((_) {});
  }

  bool get listeningAlong => listenHostId != null;

  /// The playback position, updated several times a second while playing. Listen
  /// to THIS (e.g. ValueListenableBuilder) for anything that tracks the play head;
  /// the model itself only notifies on track / play-state / queue changes.
  final ValueNotifier<Duration> positionTick = ValueNotifier(Duration.zero);

  AudioPlayer get raw => _player;

  // Public playback view. For a silent chorus member these reflect the SHARED
  // (host) state so the UI shows the right song + a moving progress bar.
  List<Track> get queue => isChorusMember ? chorus!.queue : _queue;
  int get index => isChorusMember ? chorus!.index : _index;
  Track? get current {
    if (isChorusMember) {
      final q = chorus!.queue;
      final i = chorus!.index;
      return (i >= 0 && i < q.length) ? q[i] : null;
    }
    return (_index >= 0 && _index < _queue.length) ? _queue[_index] : null;
  }

  bool get playing => isChorusMember
      ? chorus!.playing
      : casting
          ? cast.playing
          : _player.playing;
  Duration get position => isChorusMember
      ? Duration(milliseconds: _memberPositionMs())
      : casting
          ? cast.position
          : _player.position;

  /// Our own playback position: the receiver's while casting, else the engine's.
  Duration get _ownPosition => casting ? cast.position : _player.position;
  bool get _ownPlaying => casting ? cast.playing : _player.playing;

  // Fall back to the track's known metadata length until the audio source loads
  // its own duration (so a restored, not-yet-loaded session doesn't read 0:00).
  Duration get duration {
    if (isChorusMember || casting) {
      final t = current;
      return t != null ? Duration(milliseconds: (t.duration * 1000).round()) : Duration.zero;
    }
    final d = _player.duration;
    if (d != null && d > Duration.zero) return d;
    final t = current;
    return t != null ? Duration(milliseconds: (t.duration * 1000).round()) : Duration.zero;
  }

  Lyrics? get lyrics => _lyrics;

  /// A silent member's extrapolated position (their device has no audio engine).
  int _memberPositionMs() {
    if (chorus == null) return 0;
    var ms = _memberPosBaseMs;
    if (chorus!.playing) ms += DateTime.now().millisecondsSinceEpoch - _memberPosBaseAt;
    final durMs = ((current?.duration ?? 0) * 1000).round();
    if (durMs > 0 && ms > durMs) ms = durMs;
    return ms < 0 ? 0 : ms;
  }

  MediaItem _mediaItemFor(Track t) => MediaItem(
        id: t.id,
        title: t.title,
        artist: t.artistName,
        album: t.albumTitle,
        artUri: _artUriFor(t),
      );

  // A downloaded track's saved cover (offline-safe; the audio_service fork turns
  // it into a content:// URI Android Auto can read), else the server cover.
  Uri _artUriFor(Track t) {
    final local = downloads.localCoverPath(t.id);
    return local != null ? Uri.file(local) : Uri.parse(api.trackCoverUrl(t.id));
  }

  AudioSource _sourceFor(Track t) {
    final local = downloads.localPath(t.id);
    final uri = local != null ? Uri.file(local) : Uri.parse(api.streamUrl(t.id));
    return AudioSource.uri(uri, tag: _mediaItemFor(t));
  }

  // Insert/remove that keep _queue, _userQ and the audio source in lockstep.
  Future<void> _insertEntry(int at, Track t, bool userQueued) async {
    // The queue can be cleared (track ended, sign-out) while a multi-step
    // rebuild is still awaiting: then there is nothing left to edit.
    final src = _source;
    if (src == null || at < 0 || at > _queue.length) return;
    _queue.insert(at, t);
    _userQ.insert(at, userQueued);
    await src.insert(at, _sourceFor(t));
  }

  Future<void> _removeEntry(int at) async {
    final src = _source;
    if (src == null || at < 0 || at >= _queue.length) return;
    _queue.removeAt(at);
    _userQ.removeAt(at);
    await src.removeAt(at);
  }

  /// First index after the current track that belongs to the CONTEXT — i.e. just
  /// past the contiguous block of user-queued items. New "Add to queue" songs go
  /// here so the manual queue stays in FIFO order ahead of the context.
  int _userQueueEnd() {
    var at = _index + 1;
    while (at < _queue.length && at < _userQ.length && _userQ[at]) {
      at++;
    }
    return at;
  }

  /// Whether the upcoming entry at [i] is a manually-queued item (vs context).
  bool isUserQueuedAt(int i) =>
      !isChorusMember && i >= 0 && i < _userQ.length && i < _queue.length && _userQ[i];

  Future<void> playQueue(List<Track> tracks,
      {int start = 0, String? playlistId, bool? shuffle, bool anchorStart = true}) async {
    if (tracks.isEmpty) return;
    _playlistContext = playlistId;
    // `shuffle` overrides the global shuffle mode for THIS play only (used by the
    // per-playlist shuffle toggle) without flipping the playback-controls shuffle.
    final doShuffle = shuffle ?? _shuffle;
    // A silent chorus member: changing the song is a remote command to the host.
    if (isChorusMember) {
      _sendCommand(
        queue: tracks.map((t) => t.id).toList(),
        index: start,
        positionMs: 0,
        playing: true,
      );
      return;
    }
    // Manually choosing music exits any listen-along session.
    if (listenHostId != null) {
      _listenLooping = false;
      _listenGen++;
      listenHostId = null;
      listenHostName = null;
    }
    _restoreAfterCurrent = false;
    // A fresh context fully REPLACES the previous queue (incl. any manual queue).
    _contextOriginal = List.of(tracks);
    // With shuffle on we reorder the queue itself (not just_audio's shuffle mode)
    // so the visible queue is the real play order and chorus members match. Two
    // modes: when [anchorStart] (the user tapped a specific track) the tapped
    // track plays first and the rest follow randomly; otherwise (a whole-list
    // "Play"/"Shuffle" action) the ENTIRE list is randomized, so the first song
    // is random too — not the list's original first track.
    if (doShuffle && tracks.length > 1) {
      if (anchorStart) {
        final first = tracks[start];
        final rest = [
          for (var i = 0; i < tracks.length; i++)
            if (i != start) tracks[i]
        ]..shuffle();
        _queue = [first, ...rest];
      } else {
        _queue = List.of(tracks)..shuffle();
      }
      _index = 0;
    } else {
      _queue = List.of(tracks);
      _index = start;
    }
    _userQ
      ..clear()
      ..addAll(List.filled(_queue.length, false)); // all context, no manual queue
    _autoItems.clear();
    _scrobbled = false;
    _beginPlay();
    _loadLyrics();
    _applyVolume();
    notifyListeners();
    try {
      _source = ConcatenatingAudioSource(children: _queue.map(_sourceFor).toList());
      await _player.setAudioSource(_source!, initialIndex: _index);
      unawaited(_maybeAutoplay());
      if (casting) {
        // Casting: the local engine stays loaded but paused; the receiver plays.
        _castLoadFrom(_index);
        _saveSession();
        return;
      }
      await _player.play();
      _saveSession();
      // Chorus is opt-in: playback no longer auto-hosts a session. The user
      // starts Chorus explicitly from its control.
      if (isChorusHost) _broadcastChorus();
    } catch (e) {
      debugPrint('play error: $e');
    }
  }

  /// Add to the user queue: plays after the current track and any already-queued
  /// songs, but before the rest of the context resumes.
  Future<void> addToQueue(Track t) async {
    if (isChorusMember) {
      _sendCommand(queue: [...chorus!.queueIds, t.id], index: chorus!.index);
      return;
    }
    if (_source == null || _queue.isEmpty) return playQueue([t]);
    await _insertEntry(_userQueueEnd(), t, true);
    notifyListeners();
    _broadcastChorus();
  }

  /// Add a whole list (e.g. a playlist) to the user queue, in order, after the
  /// current track and anything already queued. Starts playing it if nothing is
  /// loaded.
  Future<void> addAllToQueue(List<Track> tracks) async {
    if (tracks.isEmpty) return;
    if (isChorusMember) {
      _sendCommand(
          queue: [...chorus!.queueIds, ...tracks.map((t) => t.id)], index: chorus!.index);
      return;
    }
    if (_source == null || _queue.isEmpty) return playQueue(tracks);
    var at = _userQueueEnd();
    for (final t in tracks) {
      await _insertEntry(at++, t, true);
    }
    notifyListeners();
    _broadcastChorus();
    _saveSession();
  }

  /// Clear what's coming up; the current track keeps playing. With
  /// [userQueueOnly] only the manually queued songs ("Next in queue") go and the
  /// context (playlist/album) carries on; otherwise everything after the current
  /// track is removed. User-queued items always form one contiguous block right
  /// after the current track, so both cases are a single range removal.
  Future<void> clearQueue({bool userQueueOnly = false}) async {
    if (isChorusMember) {
      // Members have no separate manual queue; ask the host to drop the upcoming.
      final ids = chorus!.queueIds;
      final keep = ids.sublist(0, (chorus!.index + 1).clamp(0, ids.length));
      _sendCommand(queue: keep, index: chorus!.index);
      return;
    }
    if (_source == null || _queue.isEmpty) return;
    final start = _index + 1;
    final end = userQueueOnly ? _userQueueEnd() : _queue.length;
    if (end <= start) return;
    _queue.removeRange(start, end);
    _userQ.removeRange(start, end);
    await _source!.removeRange(start, end);
    notifyListeners();
    _broadcastChorus();
    _saveSession();
    unawaited(_maybeAutoplay());
  }

  /// Play next: jumps to the front of the user queue (right after the current
  /// track), ahead of anything already queued.
  Future<void> playNext(Track t) async {
    if (isChorusMember) {
      final ids = [...chorus!.queueIds];
      final at = (chorus!.index + 1).clamp(0, ids.length);
      ids.insert(at, t.id);
      _sendCommand(queue: ids, index: chorus!.index);
      return;
    }
    if (_source == null || _queue.isEmpty) return playQueue([t]);
    await _insertEntry(_index + 1, t, true);
    notifyListeners();
    _broadcastChorus();
  }

  /// Remove an upcoming track from the queue (not the current one).
  Future<void> removeFromQueue(int index) async {
    if (isChorusMember) {
      if (index <= chorus!.index || index >= chorus!.queueIds.length) return;
      final ids = [...chorus!.queueIds]..removeAt(index);
      _sendCommand(queue: ids, index: chorus!.index);
      return;
    }
    if (_source == null || index <= _index || index >= _queue.length) return;
    await _removeEntry(index);
    notifyListeners();
    _broadcastChorus();
    unawaited(_maybeAutoplay());
  }

  /// Reorder an upcoming queue item (drag-to-reorder). Both indices must be after
  /// the current track; the userQ flag travels with the entry so the two queue
  /// sections stay correct.
  Future<void> moveInQueue(int from, int to) async {
    if (isChorusMember) {
      final ci = chorus!.index;
      if (from <= ci || to <= ci) return;
      final ids = [...chorus!.queueIds];
      if (from < 0 || from >= ids.length || to < 0 || to >= ids.length || from == to) return;
      final id = ids.removeAt(from);
      ids.insert(to, id);
      _sendCommand(queue: ids, index: ci);
      return;
    }
    if (_source == null) return;
    if (from <= _index || to <= _index) return;
    if (from < 0 || from >= _queue.length || to < 0 || to >= _queue.length || from == to) return;
    final t = _queue.removeAt(from);
    final f = _userQ.removeAt(from);
    _queue.insert(to, t);
    _userQ.insert(to, f);
    await _source!.move(from, to);
    notifyListeners();
    _broadcastChorus();
  }

  /// Jump to a specific track in the queue.
  Future<void> playAt(int index) async {
    if (isChorusMember) {
      if (index < 0 || index >= chorus!.queueIds.length) return;
      _sendCommand(index: index, positionMs: 0, playing: true);
      return;
    }
    if (index < 0 || index >= _queue.length) return;
    if (casting) {
      _castJumpTo(index);
      return;
    }
    await _player.seek(Duration.zero, index: index);
    await _player.play();
    _broadcastChorus();
  }

  // ---- Listen along ----
  Future<void> startListenAlong(String hostId, String hostName) async {
    // Listen-along is a personal follow — if we were hosting a chorus, end it.
    if (isChorusHost) await leaveChorusSession();
    // It plays on this device, in sync with the host: stop any cast session.
    if (casting) await stopCasting(resume: false);
    // Already following someone (or a double tap): the queue playing now is the
    // host's, so keep the one saved when the first session started.
    if (listenHostId == null && !_restoreAfterCurrent) {
      _savedQueue = List.of(_queue);
      _savedIndex = _index;
    }
    final gen = ++_listenGen;
    listenHostId = hostId;
    listenHostName = hostName;
    _restoreAfterCurrent = false;
    _listenVersion = 0;
    await _player.setLoopMode(LoopMode.off);
    notifyListeners();
    await api.syncClock(force: true); // measure clock offset before the first apply
    if (gen != _listenGen || listenHostId != hostId) return; // stopped / restarted meanwhile
    _listenLooping = true;
    _listenLoop(gen);
  }

  /// Long-poll the host's activity and keep our playback in lock-step.
  Future<void> _listenLoop(int gen) async {
    var backoffMs = 1000;
    while (_listenLooping && gen == _listenGen && listenHostId != null) {
      final hostId = listenHostId!;
      unawaited(api.syncClock()); // cached; re-measures every few minutes
      HostActivity a;
      try {
        a = await api.userActivityPoll(hostId, _listenVersion);
      } on ApiException catch (e) {
        if (e.status == 403) {
          // They turned off sharing / listen-along: stop following instead of
          // retrying forever.
          if (gen == _listenGen && listenHostId == hostId) stopListenAlong();
          break;
        }
        await Future.delayed(Duration(milliseconds: backoffMs));
        backoffMs = (backoffMs * 2).clamp(1000, 30000);
        continue;
      } catch (_) {
        await Future.delayed(Duration(milliseconds: backoffMs));
        backoffMs = (backoffMs * 2).clamp(1000, 30000); // exponential backoff
        continue;
      }
      backoffMs = 1000;
      if (!_listenLooping || gen != _listenGen || listenHostId != hostId) break;
      _listenVersion = a.version;
      await _applyHostActivity(a);
    }
  }

  /// Where the host's playback is RIGHT NOW: their reported position plus the
  /// time elapsed since it was true. With a measured clock offset that's
  /// (our estimate of server now - updatedAt), which also covers the time this
  /// response spent in transit; otherwise fall back to the server's own clock at
  /// response time (misses the download leg).
  int _hostTargetMs(HostActivity a) {
    var advance = 0;
    if (a.playing && a.updatedAt != null) {
      final srvNow = api.serverNowEstimate ?? (a.serverNow > 0 ? a.serverNow : null);
      if (srvNow != null) advance = srvNow - a.updatedAt!;
    }
    final t = a.positionMs + (advance > 0 ? advance : 0);
    return t < 0 ? 0 : t;
  }

  Future<void> _applyHostActivity(HostActivity a) async {
    if (listenHostId == null) return;
    if (!a.online) {
      stopListenAlong();
      return;
    }
    if (a.track == null) return;
    var targetMs = _hostTargetMs(a);
    if (current?.id != a.track!.id) {
      _queue = [a.track!];
      _userQ
        ..clear()
        ..add(false);
      _contextOriginal = [a.track!];
      _autoItems.clear();
      _index = 0;
      _scrobbled = false;
      _beginPlay();
      _loadLyrics();
      _applyVolume();
      notifyListeners();
      try {
        _source = ConcatenatingAudioSource(children: [_sourceFor(a.track!)]);
        await _player.setAudioSource(_source!, initialPosition: Duration(milliseconds: targetMs));
        if (a.playing) {
          // Not awaited: play() only resolves on pause. Once audio is actually
          // running, re-seek to cover the time spent loading/buffering.
          _player.play();
          await _player.processingStateStream
              .firstWhere((st) => st == ProcessingState.ready)
              .timeout(const Duration(seconds: 15), onTimeout: () => ProcessingState.ready);
          if (listenHostId != null && current?.id == a.track!.id) {
            final fresh = _hostTargetMs(a);
            if ((_player.position.inMilliseconds - fresh).abs() > 250) {
              await _player.seek(Duration(milliseconds: fresh));
            }
          }
        } else {
          await _player.pause();
        }
      } catch (e) {
        debugPrint('listen-along load error: $e');
      }
    } else {
      // With a measured clock offset the estimate is good to a few hundred ms,
      // so correct smaller drift; without one, keep the old loose threshold.
      final tolerance = api.clockOffsetMs != null ? 700 : 2000;
      if ((_player.position.inMilliseconds - targetMs).abs() > tolerance) {
        await _player.seek(Duration(milliseconds: targetMs));
      }
      if (a.playing && !_player.playing) await _player.play();
      if (!a.playing && _player.playing) await _player.pause();
    }
  }

  /// Finish/stop and wipe the now-playing controls (queue ran out, repeat off).
  Future<void> _clearPlayback() async {
    try {
      await _player.stop();
    } catch (_) {}
    _queue = [];
    _userQ.clear();
    _autoItems.clear();
    _contextOriginal = [];
    _index = 0;
    _source = null;
    _scrobbled = false;
    _lyrics = null;
    _lyricsForId = null;
    try {
      final p = await SharedPreferences.getInstance();
      await p.remove(_kSession); // don't resume a finished playlist next launch
    } catch (_) {}
    notifyListeners();
    if (isChorusHost) _broadcastChorus(); // members clear their controls too
  }

  /// Stop and wipe everything on sign-out: audio, queue, lyrics, chorus,
  /// listen-along, and the saved session — so nothing keeps playing once the user
  /// is logged out (and it won't resume on next launch).
  Future<void> signOutReset() async {
    _chorusLooping = false;
    _chorusGen++;
    _listenLooping = false;
    _listenGen++;
    _stopMemberTicker();
    chorus = null;
    listenHostId = null;
    listenHostName = null;
    _restoreAfterCurrent = false;
    if (casting) await stopCasting(resume: false);
    try {
      await _player.stop();
    } catch (_) {}
    _queue = [];
    _userQ.clear();
    _autoItems.clear();
    _contextOriginal = [];
    _index = 0;
    _source = null;
    _scrobbled = false;
    _lyrics = null;
    _lyricsForId = null;
    try {
      final p = await SharedPreferences.getInstance();
      await p.remove(_kSession);
    } catch (_) {}
    notifyListeners();
  }

  void stopListenAlong() {
    _listenLooping = false;
    _listenGen++;
    listenHostId = null;
    listenHostName = null;
    // Finish the current song, then return to the user's own queue.
    _restoreAfterCurrent = _savedQueue.isNotEmpty;
    notifyListeners();
  }

  // ---- Chorus ----
  void _startChorusLoop() {
    unawaited(api.syncClock(force: true)); // host stamps + member extrapolation
    if (_chorusLooping) return;
    _chorusLooping = true;
    _chorusLoop(++_chorusGen);
  }

  void _stopChorusLoop() {
    _chorusLooping = false;
    _chorusGen++;
  }

  /// Long-poll the shared chorus; reconcile as host (apply commands + broadcast)
  /// or as a silent member (mirror the state).
  Future<void> _chorusLoop(int gen) async {
    var backoffMs = 1000;
    while (_chorusLooping && gen == _chorusGen) {
      ChorusState? c;
      try {
        c = await api.chorusPoll(_chorusVersion);
      } catch (_) {
        await Future.delayed(Duration(milliseconds: backoffMs));
        backoffMs = (backoffMs * 2).clamp(1000, 30000); // exponential backoff
        continue;
      }
      backoffMs = 1000; // reset after a successful poll
      if (!_chorusLooping || gen != _chorusGen) break;
      if (c == null) {
        _onChorusEnded();
        break;
      }
      _chorusVersion = c.version;
      await _applyChorusUpdate(c);
    }
  }

  void _onChorusEnded() {
    final wasMember = isChorusMember;
    chorus = null;
    _chorusLooping = false;
    _chorusGen++;
    _stopMemberTicker();
    if (wasMember) _player.pause();
    notifyListeners();
  }

  Future<void> _applyChorusUpdate(ChorusState c) async {
    final wasMember = isChorusMember;
    chorus = c;
    if (c.isHost) {
      _stopMemberTicker();
      if (c.commands.isNotEmpty) await _applyHostCommands(c.commands, c);
      notifyListeners();
    } else if (c.isPending) {
      // Awaiting approval — keep our own music; just reflect the pending state.
      _stopMemberTicker();
      notifyListeners();
    } else {
      // Approved member — silent remote mirroring the host.
      if (!wasMember && casting) await stopCasting(resume: false);
      if (!wasMember) await _player.pause();
      _setMemberBase(c);
      _ensureMemberTicker();
      // Load lyrics for the shared current track when it changes.
      final t = current;
      if (t != null && t.id != _lyricsForId) _loadLyrics();
      notifyListeners();
    }
  }

  void _setMemberBase(ChorusState c) {
    // Same idea as listen-along: extrapolate from when the host's position was
    // true, using our server-clock estimate when we have one.
    final srvNow = api.serverNowEstimate ?? (c.serverNow > 0 ? c.serverNow : null);
    final advance = (c.playing && srvNow != null) ? (srvNow - c.updatedAt) : 0;
    _memberPosBaseMs = c.positionMs + (advance > 0 ? advance : 0);
    _memberPosBaseAt = DateTime.now().millisecondsSinceEpoch;
    positionTick.value = Duration(milliseconds: _memberPositionMs());
  }

  void _ensureMemberTicker() {
    _memberTicker ??= Timer.periodic(const Duration(milliseconds: 300), (_) {
      if (isChorusMember && chorus!.playing) {
        positionTick.value = Duration(milliseconds: _memberPositionMs());
      }
    });
  }

  void _stopMemberTicker() {
    _memberTicker?.cancel();
    _memberTicker = null;
  }

  /// Host: apply queued member commands to the real player, then broadcast truth.
  Future<void> _applyHostCommands(List<ChorusPatch> cmds, ChorusState c) async {
    // Merge: last defined value per field wins across the batch.
    List<String>? tQueue;
    int? tIndex;
    int? tPos;
    bool? tPlaying;
    for (final p in cmds) {
      if (p.queue != null) tQueue = p.queue;
      if (p.index != null) tIndex = p.index;
      if (p.positionMs != null) tPos = p.positionMs;
      if (p.playing != null) tPlaying = p.playing;
    }
    _applyingChorus = true;
    try {
      final localIds = _queue.map((t) => t.id).toList();
      if (tQueue != null && !_idsEqual(tQueue, localIds)) {
        final curId = current?.id;
        // A queue EDIT that keeps the current track (add to queue / play next /
        // remove upcoming) with no explicit seek or play/pause → reconcile the
        // upcoming items in place WITHOUT restarting the current song. Anything
        // else (song change, explicit seek/play) → rebuild the source.
        // A queue EDIT that keeps the current track (add to queue / play next /
        // remove upcoming) with no explicit seek or play/pause → reconcile just
        // the upcoming items WITHOUT restarting the current song. Anything else
        // (song change, explicit seek/play) → rebuild the source.
        final keepsCurrent =
            curId != null && _source != null && tQueue.contains(curId) && tPos == null && tPlaying == null;
        if (keepsCurrent) {
          await _reconcileUpcoming(tQueue, c);
        } else {
          final resolved = await _resolveTracks(tQueue, c);
          if (resolved.isNotEmpty) {
            _queue = resolved;
            _userQ
              ..clear()
              ..addAll(List.filled(_queue.length, false));
            _contextOriginal = List.of(_queue);
            _index = (tIndex ?? 0).clamp(0, _queue.length - 1);
            _scrobbled = false;
            _beginPlay();
            _loadLyrics();
            _applyVolume();
            _source = ConcatenatingAudioSource(children: _queue.map(_sourceFor).toList());
            await _player.setAudioSource(_source!,
                initialIndex: _index, initialPosition: Duration(milliseconds: tPos ?? 0));
            if (casting) {
              _castLoadFrom(_index,
                  position: Duration(milliseconds: tPos ?? 0), autoplay: tPlaying ?? cast.playing);
            }
          }
        }
      } else {
        if (tIndex != null && tIndex != _index && tIndex >= 0 && tIndex < _queue.length) {
          if (casting) {
            _castJumpTo(tIndex, position: Duration(milliseconds: tPos ?? 0));
          } else {
            await _player.seek(Duration(milliseconds: tPos ?? 0), index: tIndex);
          }
        } else if (tPos != null) {
          if (casting) {
            cast.seek(Duration(milliseconds: tPos));
          } else {
            await _player.seek(Duration(milliseconds: tPos));
          }
        }
      }
      if (tPlaying != null) {
        if (casting) {
          if (tPlaying && !cast.playing) cast.play();
          if (!tPlaying && cast.playing) cast.pause();
        } else {
          if (tPlaying && !_player.playing) await _player.play();
          if (!tPlaying && _player.playing) await _player.pause();
        }
        _lastHostPlaying = tPlaying;
      }
    } catch (e) {
      debugPrint('chorus apply command error: $e');
    } finally {
      _applyingChorus = false;
    }
    _broadcastChorus();
  }

  /// Host: replace the UPCOMING portion of the queue with [newIds] (everything
  /// after the current track), leaving the current track playing untouched. We
  /// rebuild the whole upcoming region rather than diffing it in place — that's
  /// gapless AND can't duplicate entries (the old in-place diff could leave a
  /// moved track in place *and* re-insert it).
  Future<void> _reconcileUpcoming(List<String> newIds, ChorusState c) async {
    if (_source == null) return;
    final curId = current?.id;
    final ci = curId == null ? -1 : newIds.indexOf(curId);
    final desired = ci >= 0 ? newIds.sublist(ci + 1) : newIds;
    // Drop everything after the current track.
    while (_queue.length > _index + 1) {
      await _removeEntry(_queue.length - 1);
    }
    // Re-add the desired upcoming order (member-driven items count as context).
    for (final id in desired) {
      final t = await _resolveOne(id, c);
      if (t != null) await _insertEntry(_queue.length, t, false);
    }
  }

  /// Resolve a single track id (local queue → hydrated chorus queue → server).
  Future<Track?> _resolveOne(String id, ChorusState c) async {
    for (final t in _queue) {
      if (t.id == id) return t;
    }
    for (final t in c.queue) {
      if (t.id == id) return t;
    }
    try {
      final r = await api.tracksByIds([id]);
      if (r.isNotEmpty) return r.first;
    } catch (_) {}
    return null;
  }

  /// Resolve track ids to Track objects: from the current queue or the hydrated
  /// chorus queue first, then fetch any still-missing ids from the server.
  Future<List<Track>> _resolveTracks(List<String> ids, ChorusState c) async {
    final pool = <String, Track>{};
    for (final t in _queue) {
      pool[t.id] = t;
    }
    for (final t in c.queue) {
      pool[t.id] = t;
    }
    final missing = ids.where((id) => !pool.containsKey(id)).toSet().toList();
    if (missing.isNotEmpty) {
      try {
        final fetched = await api.tracksByIds(missing);
        for (final t in fetched) {
          pool[t.id] = t;
        }
      } catch (_) {}
    }
    return ids.map((id) => pool[id]).whereType<Track>().toList();
  }

  /// Host: publish our real playback as the chorus's source of truth.
  void _broadcastChorus() {
    if (!isChorusHost || _applyingChorus) return;
    api
        .postChorusState(
          _queue.map((t) => t.id).toList(),
          _index,
          _ownPosition.inMilliseconds,
          _ownPlaying,
          atServerMs: api.serverNowEstimate, // when that position was true
        )
        .catchError((_) {});
  }

  /// Member: ask the host to change playback.
  void _sendCommand({List<String>? queue, int? index, int? positionMs, bool? playing}) {
    if (!isChorusMember) return;
    api
        .sendChorusCommand(queue: queue, index: index, positionMs: positionMs, playing: playing)
        .catchError((_) {});
  }

  bool _idsEqual(List<String> a, List<String> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  /// Start hosting a chorus from the current queue.
  Future<void> startChorus(String mode) async {
    if (_queue.isEmpty) return;
    try {
      final c = await api.startChorus(
        mode,
        _queue.map((t) => t.id).toList(),
        _index,
        _ownPosition.inMilliseconds,
        _ownPlaying,
      );
      chorus = c;
      _chorusVersion = c.version;
      _lastHostPlaying = _ownPlaying;
      notifyListeners();
      _startChorusLoop();
    } catch (e) {
      debugPrint('startChorus error: $e');
    }
  }

  Future<void> setChorusMode(String mode) async {
    // The mode change bumps the server version; the long-poll picks it up.
    await api.setChorusMode(mode).catchError((_) {});
  }

  /// Begin following a chorus after joining/requesting (kicks off the long-poll).
  void joinedChorus() {
    _chorusVersion = 0; // force an immediate hydrate on the first poll
    _startChorusLoop();
  }

  /// Host actions (approve/deny/remove) bump the server version on their own, so
  /// the long-poll refreshes automatically — nothing to force here.
  Future<void> refreshChorus() async {}

  Future<void> leaveChorusSession() async {
    final wasMember = isChorusMember;
    await api.leaveChorus().catchError((_) {});
    chorus = null;
    _stopChorusLoop();
    _stopMemberTicker();
    if (wasMember) await _player.pause();
    notifyListeners();
  }

  Future<void> toggle() async {
    if (isChorusMember) {
      _sendCommand(playing: !chorus!.playing, positionMs: _memberPositionMs());
      return;
    }
    if (casting) {
      if (cast.playing) {
        cast.pause();
      } else if (cast.playerState == 'IDLE' && _queue.isNotEmpty) {
        _castLoadFrom(_index); // finished / never loaded: start the current track over
      } else {
        cast.play();
      }
      _broadcastChorus();
      return;
    }
    if (_player.playing) {
      await _player.pause();
    } else {
      await _player.play();
    }
    // Broadcast handled by the playerStateStream transition listener.
  }

  // Manual next/previous wrap around the ends so a playlist always loops.
  Future<void> next() async {
    if (isChorusMember) {
      final n = chorus!.queueIds.length;
      if (n == 0) return;
      _sendCommand(index: (chorus!.index + 1) % n, positionMs: 0, playing: true);
      return;
    }
    if (casting) {
      if (_queue.isNotEmpty) _castJumpTo(_index + 1 < _queue.length ? _index + 1 : 0);
      return;
    }
    if (_player.hasNext) {
      await _player.seekToNext();
    } else {
      await _player.seek(Duration.zero, index: 0); // wrap to first
    }
    _broadcastChorus();
  }

  Future<void> previous() async {
    if (isChorusMember) {
      final n = chorus!.queueIds.length;
      if (n == 0) return;
      if (_memberPositionMs() > 3000) {
        _sendCommand(positionMs: 0);
      } else {
        _sendCommand(index: (chorus!.index - 1 + n) % n, positionMs: 0, playing: true);
      }
      return;
    }
    if (casting) {
      if (cast.position.inSeconds > 3) {
        cast.seek(Duration.zero);
        _broadcastChorus();
      } else if (_queue.isNotEmpty) {
        _castJumpTo(_index > 0 ? _index - 1 : _queue.length - 1);
      }
      return;
    }
    if (_player.position.inSeconds > 3) {
      await _player.seek(Duration.zero);
    } else if (_player.hasPrevious) {
      await _player.seekToPrevious();
    } else {
      final last = _queue.isEmpty ? 0 : _queue.length - 1;
      await _player.seek(Duration.zero, index: last); // wrap to last
    }
    _broadcastChorus();
  }

  Future<void> seek(Duration d) async {
    if (isChorusMember) {
      _sendCommand(positionMs: d.inMilliseconds);
      _memberPosBaseMs = d.inMilliseconds; // optimistic local UI
      _memberPosBaseAt = DateTime.now().millisecondsSinceEpoch;
      positionTick.value = d;
      notifyListeners();
      return;
    }
    if (casting) {
      cast.seek(d);
      positionTick.value = d;
      _broadcastChorus();
      return;
    }
    if (_xfade?.active ?? false) {
      _abortCrossfade();
      _xfadeFromIndex = null; // may overlap again if it reaches the end once more
    }
    await _player.seek(d);
    _broadcastChorus();
  }

  /// Seek relative to the current position, clamped to [0, duration]. Used by the
  /// desktop left/right-arrow shortcuts (±10s). Routes through [seek] so it works
  /// for a chorus member (remote command) too.
  Future<void> nudgeSeek(Duration delta) async {
    var target = position + delta;
    if (target < Duration.zero) target = Duration.zero;
    final d = duration;
    if (d > Duration.zero && target > d) target = d;
    await seek(target);
  }

  /// Adjust volume by [delta], clamped to [0, 1]. Used by the desktop up/down-arrow
  /// and mouse-wheel volume shortcuts.
  Future<void> nudgeVolume(double delta) async {
    await setVolume((volume + delta).clamp(0.0, 1.0));
  }

  /// Set the USER volume (what the slider shows). While casting this is the
  /// receiver's volume; locally the engine gets it scaled by normalization/fade.
  Future<void> setVolume(double v) async {
    final nv = v.clamp(0.0, 1.0);
    if (casting) {
      cast.setVolume(nv);
      notifyListeners();
      return;
    }
    _userVolume = nv;
    _applyVolume();
    notifyListeners(); // update the slider immediately, even while paused
    _volumeSaveTimer?.cancel();
    _volumeSaveTimer = Timer(const Duration(milliseconds: 600), () async {
      try {
        final p = await SharedPreferences.getInstance();
        await p.setDouble(_kVolume, _userVolume);
      } catch (_) {}
    });
  }

  Timer? _volumeSaveTimer;

  /// The user's volume (0..1), never the normalized / faded engine volume.
  double get volume => casting ? cast.volume : _userVolume;

  // ---- Repeat (off / all / one) + shuffle ----
  LoopMode get loopMode => _player.loopMode;
  bool get shuffleEnabled => _shuffle;

  Future<void> cycleRepeat() async {
    const order = [LoopMode.off, LoopMode.all, LoopMode.one];
    final next = order[(order.indexOf(_player.loopMode) + 1) % order.length];
    await _player.setLoopMode(next);
    if (casting) cast.setRepeatSingle(next == LoopMode.one);
    notifyListeners();
    if (next == LoopMode.off) unawaited(_maybeAutoplay());
  }

  Future<void> toggleShuffle() => setShuffle(!_shuffle);

  /// Turn shuffle on/off. Only the UPCOMING CONTEXT is reordered — the current
  /// track keeps playing (gapless) and the user queue stays in place. Turning it
  /// off restores the context's original order. Done by editing only the entries
  /// after the current one, so it never disturbs playback or duplicates anything.
  Future<void> setShuffle(bool on) async {
    // A silent member can't reorder locally — ask the host to reshuffle.
    if (isChorusMember) {
      final q = chorus!.queue;
      final i = chorus!.index;
      if (q.length <= 1 || i < 0 || i >= q.length) return;
      final cur = q[i];
      final rest = [
        for (var k = 0; k < q.length; k++)
          if (k != i) q[k]
      ]..shuffle();
      final reordered = [cur, ...rest];
      _sendCommand(queue: reordered.map((t) => t.id).toList(), index: 0);
      return;
    }
    if (on == _shuffle) return;
    _shuffle = on;
    if (_queue.isEmpty || _source == null) {
      notifyListeners();
      return;
    }
    // Split the upcoming region into its user-queue and context parts.
    final upcomingUser = <Track>[];
    final upcomingContext = <Track>[];
    for (var i = _index + 1; i < _queue.length; i++) {
      (_userQ[i] ? upcomingUser : upcomingContext).add(_queue[i]);
    }
    if (upcomingContext.length > 1) {
      if (on) {
        upcomingContext.shuffle();
      } else {
        // Restore the context's original relative order.
        final orig = <String, int>{
          for (var i = 0; i < _contextOriginal.length; i++) _contextOriginal[i].id: i
        };
        upcomingContext.sort(
            (a, b) => (orig[a.id] ?? 1 << 30).compareTo(orig[b.id] ?? 1 << 30));
      }
    }
    // Rebuild only the upcoming region (everything after the current track):
    // user queue first (FIFO), then the reordered context. Current keeps playing.
    while (_queue.length > _index + 1) {
      await _removeEntry(_queue.length - 1);
    }
    for (final t in upcomingUser) {
      await _insertEntry(_queue.length, t, true);
    }
    for (final t in upcomingContext) {
      await _insertEntry(_queue.length, t, false);
    }
    notifyListeners();
    _broadcastChorus();
    _saveSession();
  }

  /// Shuffle a list and start playing immediately (used by "Shuffle" buttons).
  /// Randomizes the whole list, so the first song is random too.
  Future<void> shuffleAndPlay(List<Track> tracks, {String? playlistId}) async {
    if (tracks.isEmpty) return;
    _shuffle = true;
    await playQueue(tracks, playlistId: playlistId, shuffle: true, anchorStart: false);
  }

  // ---- Preview mode (Rewind background music) ----
  // The Android audio backend supports only ONE AudioPlayer, so Rewind can't own
  // a player of its own. Instead it borrows this one: beginPreview() snapshots the
  // real queue/position/state, previewTrack() crossfades between song snippets,
  // and endPreview() puts the user's queue back exactly where it was. While
  // previewing, nothing scrobbles, saves the session, broadcasts presence or
  // triggers stall recovery / end-of-queue cleanup (see the _previewing guards).
  bool _previewing = false;
  List<Track> _pvQueue = [];
  List<bool> _pvUserQ = [];
  List<Track> _pvContext = [];
  int _pvIndex = 0;
  Duration _pvPos = Duration.zero;
  bool _pvWasPlaying = false;
  LoopMode _pvLoop = LoopMode.off;
  double _pvVolume = 1.0;
  String? _pvPlaylist;
  int _pvToken = 0; // bumps on every preview op so a superseded fade/load bails out
  double _pvTarget = 1.0; // preview loudness (0 when muted)

  bool get previewing => _previewing;

  /// Start borrowing the player for previews. Returns false (stay silent) while
  /// in a Chorus or listen-along, where hijacking playback would break the session.
  Future<bool> beginPreview() async {
    if (_previewing) return true;
    if (inChorus || listeningAlong || casting) return false;
    _pvQueue = List.of(_queue);
    _pvUserQ = List.of(_userQ);
    _pvContext = List.of(_contextOriginal);
    _pvIndex = _index;
    _pvPos = _player.position;
    _pvWasPlaying = _player.playing;
    _pvLoop = _player.loopMode;
    _pvVolume = _userVolume;
    _pvPlaylist = _playlistContext;
    _pvTarget = _pvVolume > 0 ? _pvVolume : 1.0;
    await _saveSession(); // persist the real session before the engine is touched
    _previewing = true;
    _updateFadeTimer(); // previews run their own fades
    try {
      if (_player.playing) await _fadeTo(0, 300);
      await _player.pause();
      // Loop the snippet so a short card never "completes" the source.
      await _player.setLoopMode(LoopMode.one);
    } catch (_) {}
    return true;
  }

  /// Crossfade to [t], starting ~30% in (past most intros, often near a chorus).
  Future<void> previewTrack(Track t) async {
    if (!_previewing) return;
    final token = ++_pvToken;
    try {
      if (_player.playing) await _fadeTo(0, 350, token: token);
      if (token != _pvToken) return;
      await _player.setAudioSource(_sourceFor(t), initialPosition: _previewStart(t));
      if (token != _pvToken) return;
      await _player.setVolume(0);
      _player.play(); // not awaited: just_audio's play() resolves only on pause/stop
      await _fadeTo(_pvTarget, 700, token: token);
    } catch (e) {
      debugPrint('preview error: $e');
    }
  }

  Duration _previewStart(Track t) {
    final secs = t.duration;
    if (secs <= 0) return Duration.zero;
    final s = (secs * 0.3).clamp(0, 75);
    return Duration(milliseconds: (s * 1000).round());
  }

  /// Hold-to-pause on a Rewind card pauses the music too.
  Future<void> setPreviewPaused(bool paused) async {
    if (!_previewing) return;
    if (paused) {
      await _player.pause();
    } else {
      _player.play();
    }
  }

  Future<void> setPreviewMuted(bool muted) async {
    if (!_previewing) return;
    _pvTarget = muted ? 0 : (_pvVolume > 0 ? _pvVolume : 1.0);
    ++_pvToken; // cancel any in-flight fade so it doesn't override the mute
    await _player.setVolume(_pvTarget);
  }

  /// Stop previewing and restore the user's queue, position, repeat mode, volume
  /// and play state exactly as they were before Rewind opened.
  Future<void> endPreview() async {
    if (!_previewing) return;
    final token = ++_pvToken;
    try {
      if (_player.playing) await _fadeTo(0, 300, token: token);
      await _player.pause();
    } catch (_) {}
    _queue = _pvQueue;
    _userQ
      ..clear()
      ..addAll(_pvUserQ);
    _contextOriginal = _pvContext;
    _index = _pvIndex;
    _playlistContext = _pvPlaylist;
    try {
      await _player.setLoopMode(_pvLoop);
      if (_queue.isNotEmpty) {
        _source = ConcatenatingAudioSource(children: _queue.map(_sourceFor).toList());
        await _player.setAudioSource(_source!,
            initialIndex: _index, initialPosition: _pvPos, preload: _pvWasPlaying);
      } else {
        _source = null;
        await _player.stop();
      }
    } catch (e) {
      debugPrint('preview restore error: $e');
    }
    _previewing = false;
    // Back to the user's volume x normalization for the restored track.
    _fadeGain = 1.0;
    _lastApplied = -1;
    _applyVolume();
    _updateFadeTimer();
    _lastPos = _pvPos;
    _frozenTicks = 0;
    if (_queue.isNotEmpty) {
      if (_pvWasPlaying) {
        _player.play();
      } else if (!kIsWeb && Platform.isAndroid) {
        // Paused + not preloaded: republish so the notification / car card shows
        // the user's own song again instead of the last preview.
        setMediaBrowsingNowPlaying(
          item: _mediaItemFor(_queue[_index]),
          queue: _queue.map(_mediaItemFor).toList(),
          index: _index,
          position: _pvPos,
        );
      }
    }
    notifyListeners();
  }

  Future<void> _fadeTo(double target, int ms, {int? token}) async {
    final from = _player.volume;
    const steps = 12;
    for (var i = 1; i <= steps; i++) {
      if (token != null && token != _pvToken) return;
      await _player.setVolume(from + (target - from) * i / steps);
      await Future.delayed(Duration(milliseconds: ms ~/ steps));
    }
  }

  // ---- Per-track bookkeeping ----
  /// A new track became current (natural advance, skip, jump).
  void _onTrackStarted() {
    _scrobbled = false;
    _beginPlay();
    _loadLyrics();
    _postActivity();
    final xf = _xfade;
    if (xf != null && xf.active && !_xfadeHandoff) {
      // Desktop crossfade: hand over if this is the track the overlap is playing.
      if (_index == _xfadeToIndex && current?.id == xf.trackId && _player.playing) {
        _xfadeFromIndex = null;
        unawaited(_handoffCrossfade());
      } else {
        _abortCrossfade();
        _xfadeFromIndex = null;
        if (_player.playing) _startFadeIn();
      }
    } else {
      if (_xfadeHandoff) _abortCrossfade();
      _xfadeFromIndex = null;
      if (_player.playing) _startFadeIn();
    }
    _applyVolume(); // the new track's normalization factor
    unawaited(_maybeAutoplay());
  }

  /// Reset the per-play listening tally (scrobble completion).
  void _beginPlay() {
    _playStartedAt = null;
    _listenedMs = 0;
    _completeSent = false;
    _lastTickPos = Duration.zero;
  }

  /// Every play-head update (local engine, or the receiver while casting).
  void _onPlayhead(Duration pos, {required bool playing}) {
    // Rewind previews never count as plays (they'd skew next year's stats).
    if (!_previewing) {
      final t = current;
      // Only while actually playing: a session restored paused past 0:05 must
      // not record a play on launch.
      if (!_scrobbled && playing && pos.inSeconds >= 5 && t != null) {
        _scrobbled = true;
        api.scrobble(t.id, playlistId: _playlistContext).catchError((_) {});
      }
      _trackListen(pos, playing);
    }
    // Position ticks go to their own notifier: only the progress bar, time
    // labels, mini-player ring and lyrics listen to it. Notifying the whole
    // model here rebuilt every PlayerModel watcher (player bar, track tables,
    // friends panel, queue…) several times a second, which dominated CPU use on
    // desktop. Track / play-state / queue changes still notifyListeners().
    if (!isChorusMember) positionTick.value = pos;
  }

  /// Count real listening time (seeks don't count) and send the completion
  /// scrobble once the play reaches 50% or 4 minutes (tracks >= 30 s only).
  void _trackListen(Duration pos, bool playing) {
    if (isChorusMember) return;
    final t = current;
    if (t == null) return;
    final durMs = duration.inMilliseconds;
    final prev = _lastTickPos;
    _lastTickPos = pos;
    // Repeat-one wrap (end -> start of the same track) begins a new play.
    if (durMs > 0 &&
        _listenedMs > 0 &&
        pos.inMilliseconds < 2000 &&
        prev.inMilliseconds > durMs - 4000) {
      _beginPlay();
      _lastTickPos = pos;
      return;
    }
    if (!playing) return;
    final d = (pos - prev).inMilliseconds;
    if (d > 0 && d < 2500) {
      _listenedMs += d;
      _playStartedAt ??= DateTime.now().subtract(Duration(milliseconds: _listenedMs));
    }
    if (_completeSent || durMs < 30000) return;
    if (_listenedMs >= durMs ~/ 2 || _listenedMs >= 240000) {
      _completeSent = true;
      api.scrobbleComplete(t.id, _playStartedAt ?? DateTime.now()).catchError((_) {});
    }
  }

  /// A stream that fails with an auth error (expired / revoked media token) is
  /// retried once with a fresh token instead of waiting for the stall watchdog.
  void _onPlaybackError(Object e) {
    if (_previewing || casting || isChorusMember) return;
    final t = current;
    if (t == null || downloads.localPath(t.id) != null) return;
    final msg = '$e'.toLowerCase();
    final authLike = msg.contains('401') ||
        msg.contains('403') ||
        msg.contains('unauthorized') ||
        msg.contains('forbidden') ||
        msg.contains('failed to open');
    if (!authLike) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    if (now - _lastAuthRecoveryMs < 30000) return;
    _lastAuthRecoveryMs = now;
    api.ensureFreshToken().then((ok) {
      if (ok && !_previewing && !casting && _queue.isNotEmpty) _recoverStream();
    }).catchError((_) {});
  }

  void _onSettingsChanged() {
    if (_settings.autoplay != _lastAutoplaySetting) {
      _lastAutoplaySetting = _settings.autoplay;
      if (_settings.autoplay) {
        unawaited(_maybeAutoplay());
      } else {
        unawaited(_dropUpcomingAutoplay());
      }
      notifyListeners(); // the queue's autoplay switch
    }
    if (_settings.normalize != _lastNormalize) {
      _lastNormalize = _settings.normalize;
      if (casting) cast.reapplyGain();
    }
    _applyVolume();
    _updateFadeTimer();
  }

  Future<void> _loadVolume() async {
    try {
      final p = await SharedPreferences.getInstance();
      final v = p.getDouble(_kVolume);
      if (v != null && !_previewing) {
        _userVolume = v.clamp(0.0, 1.0);
        _applyVolume();
        notifyListeners();
      }
    } catch (_) {}
  }

  // ---- Loudness normalization ----
  /// Spec formula (identical on every client): target -14 LUFS, attenuation
  /// only, clamped to [0.25, 1]. 1.0 when off or the track isn't measured yet.
  double _normFactor(Track? t) =>
      loudnessNormFactor(t?.loudnessLufs, normalize: _settings.normalize);

  /// Push user volume x normalization x fade to the engine. Rewind previews
  /// drive the volume themselves; while casting the receiver has its own.
  void _applyVolume() {
    if (_previewing || casting) return;
    final v = (_userVolume * _normFactor(current) * _fadeGain).clamp(0.0, 1.0);
    if ((v - _lastApplied).abs() < 0.001) return;
    _lastApplied = v;
    _player.setVolume(v).catchError((_) {});
  }

  // ---- Fade / crossfade (fadeSeconds setting) ----
  // A true crossfade on Android and desktop. A second player ([CrossfadeOverlap]:
  // a plain ExoPlayer on Android, libmpv on desktop) starts the next track N
  // seconds early and fades in (equal power) while the engine fades out; after
  // the engine advances it is seeked to the overlap player's position and takes
  // back over with a short swap. Falls back to a plain fade-out / fade-in if the
  // overlap can't run (e.g. paused / seeked mid-overlap, repeat-one).
  // A 50 ms ticker runs only while playing with fading enabled.
  final CrossfadeOverlap? _xfade = CrossfadeOverlap.forPlatform();
  int? _xfadeFromIndex; // track whose ending started the overlap (one try per track)
  int? _xfadeToIndex;
  bool _xfadeHandoff = false;

  bool get _fadeWanted =>
      _settings.fadeSeconds > 0 && !_previewing && !casting && _player.playing;

  void _updateFadeTimer() {
    if (_fadeWanted) {
      _fadeTimer ??= Timer.periodic(const Duration(milliseconds: 50), (_) => _fadeTick());
      return;
    }
    _fadeTimer?.cancel();
    _fadeTimer = null;
    _fadeInStartMs = null;
    _abortCrossfade();
    if (_fadeGain != 1.0) {
      _fadeGain = 1.0;
      _applyVolume();
    }
  }

  void _startFadeIn() {
    if (_settings.fadeSeconds <= 0 || _previewing || casting) return;
    _fadeInStartMs = DateTime.now().millisecondsSinceEpoch;
    _fadeGain = 0;
  }

  // Fade-in = half the fade length, 0.5..4 s (a full 12 s fade-in would mute
  // the start of every song).
  int get _fadeInMs => (_settings.fadeSeconds * 500).clamp(500, 4000);

  /// The track the queue moves to after this one, or null (end of queue).
  int? get _nextIndex {
    if (_index + 1 < _queue.length) return _index + 1;
    if (_player.loopMode == LoopMode.all && _queue.isNotEmpty) return 0;
    return null;
  }

  bool get _crossfadeAllowed =>
      _xfade != null &&
      !isChorusMember &&
      !listeningAlong &&
      !casting &&
      !_previewing &&
      _player.loopMode != LoopMode.one;

  void _fadeTick() {
    final n = _settings.fadeSeconds;
    if (n <= 0 || _previewing || casting || _xfadeHandoff) return;
    final xf = _xfade;
    // The engine already advanced but the handoff hasn't begun yet: keep it
    // silent (the overlap player carries the audio) instead of a 0:00 echo.
    if (xf != null && xf.active && _index != _xfadeFromIndex) return;
    var g = 1.0;
    double? inGain;
    final dur = _player.duration;
    final next = _nextIndex;
    final hasNext = next != null || _player.loopMode == LoopMode.one;
    if (dur != null && hasNext && dur.inMilliseconds > n * 3000) {
      final win = n * 1000;
      final remain = (dur - _player.position).inMilliseconds;
      if (remain < win) {
        final r = (remain / win).clamp(0.0, 1.0);
        // next == _index: a one-track queue on repeat-all would fade over itself.
        if (xf != null && next != null && next != _index && _crossfadeAllowed) {
          if (!xf.active && _xfadeFromIndex != _index && remain > 1500) _startCrossfade(next);
        }
        if (xf != null && xf.active) {
          final x = 1 - r; // 0 -> 1 across the overlap; equal-power curves
          g = math.cos(x * math.pi / 2);
          inGain = math.sin(x * math.pi / 2);
        } else {
          g = r * r; // perceptual (roughly logarithmic) fade-out
        }
      }
    }
    final fi = _fadeInStartMs;
    if (fi != null) {
      final el = DateTime.now().millisecondsSinceEpoch - fi;
      if (el >= _fadeInMs) {
        _fadeInStartMs = null;
      } else {
        final f = el / _fadeInMs;
        g = math.min(g, f * f);
      }
    }
    if (inGain != null && xf != null) {
      final to = _xfadeToIndex;
      final t = (to != null && to < _queue.length) ? _queue[to] : null;
      xf.setVolume(_userVolume * _normFactor(t) * inGain);
    }
    if ((g - _fadeGain).abs() >= 0.01 || (g == 1.0 && _fadeGain != 1.0) || (g == 0 && _fadeGain != 0)) {
      _fadeGain = g;
      _applyVolume();
    }
  }

  void _startCrossfade(int next) {
    final xf = _xfade;
    if (xf == null || next >= _queue.length) return;
    final t = _queue[next];
    _xfadeFromIndex = _index;
    _xfadeToIndex = next;
    xf.start(t.id, downloads.localPath(t.id) ?? api.streamUrl(t.id));
  }

  /// The engine advanced to the overlap's track: line it up with the overlap
  /// player (seek to its position while silent), then swap back to the engine.
  Future<void> _handoffCrossfade() async {
    final xf = _xfade;
    if (xf == null) return;
    _xfadeHandoff = true;
    _fadeInStartMs = null;
    _fadeGain = 0;
    _applyVolume();
    final norm = _normFactor(current);
    await xf.setVolume(_userVolume * norm);
    Future<void> ready() => _player.processingStateStream
        .firstWhere((s) => s == ProcessingState.ready)
        .timeout(const Duration(seconds: 3), onTimeout: () => ProcessingState.ready);
    try {
      await ready();
      if (!_xfadeHandoff) return;
      // Small lead for the seek's own latency.
      await _player.seek(xf.position + const Duration(milliseconds: 120));
      await ready();
      await Future.delayed(const Duration(milliseconds: 120));
    } catch (_) {}
    // Short equal-power swap (~200 ms) masks any residual offset.
    const steps = 8;
    for (var i = 1; i <= steps; i++) {
      if (!_xfadeHandoff) return; // aborted (skip / pause / seek)
      final x = i / steps;
      _fadeGain = math.sin(x * math.pi / 2);
      _applyVolume();
      await xf.setVolume(_userVolume * norm * math.cos(x * math.pi / 2));
      await Future.delayed(const Duration(milliseconds: 25));
    }
    await xf.stop();
    _xfadeHandoff = false;
    _fadeGain = 1.0;
    _applyVolume();
  }

  /// Drop any overlap in progress (the engine's own fade logic takes over).
  void _abortCrossfade() {
    final xf = _xfade;
    if (xf == null || (!xf.active && !_xfadeHandoff)) return;
    _xfadeHandoff = false;
    xf.stop();
  }

  // ---- Autoplay (radio when the queue runs out) ----
  bool get autoplayEnabled => _settings.autoplay;
  void setAutoplay(bool on) => _settings.setAutoplay(on);

  /// Whether the upcoming entry at [i] was appended by autoplay.
  bool isAutoplayAt(int i) =>
      !isChorusMember && i >= 0 && i < _queue.length && _autoItems.contains(_queue[i]);

  /// When the LAST track of the queue starts (and autoplay is on), fetch similar
  /// tracks and append them as context so playback continues gaplessly. Not in
  /// Chorus member mode, listen-along or Rewind preview, nor with repeat on.
  Future<void> _maybeAutoplay() async {
    if (!_settings.autoplay || _autoplayFetching) return;
    if (isChorusMember || listeningAlong || _previewing || _restoreAfterCurrent) return;
    if (_source == null || _queue.isEmpty || _index != _queue.length - 1) return;
    if (_player.loopMode != LoopMode.off) return;
    final seed = current;
    if (seed == null) return;
    _autoplayFetching = true;
    try {
      final ids = _queue.map((t) => t.id).toList();
      final exclude = ids.length > 60 ? ids.sublist(ids.length - 60) : ids;
      final tracks = await api.radio(seed.id, exclude: exclude, limit: 20);
      // Re-check: the queue may have moved on while the request was in flight.
      if (!_settings.autoplay ||
          _previewing ||
          isChorusMember ||
          listeningAlong ||
          _source == null ||
          current?.id != seed.id ||
          _index != _queue.length - 1) {
        return;
      }
      final have = _queue.map((t) => t.id).toSet();
      var added = 0;
      for (final t in tracks) {
        if (!have.add(t.id)) continue;
        _autoItems.add(t);
        await _insertEntry(_queue.length, t, false);
        added++;
      }
      if (added > 0) {
        notifyListeners();
        _broadcastChorus();
        _saveSession();
      }
    } catch (e) {
      debugPrint('autoplay fetch failed: $e');
    } finally {
      _autoplayFetching = false;
    }
  }

  /// Autoplay turned off: drop the radio tracks still to come.
  Future<void> _dropUpcomingAutoplay() async {
    if (_source == null || isChorusMember) return;
    var changed = false;
    for (var i = _queue.length - 1; i > _index; i--) {
      final t = _queue[i];
      if (_autoItems.contains(t)) {
        _autoItems.remove(t);
        await _removeEntry(i);
        changed = true;
      }
    }
    if (changed) {
      notifyListeners();
      _broadcastChorus();
      _saveSession();
    }
  }

  // ---- Chromecast ----
  /// Casting is unavailable as a Chorus member (no local playback to move) and
  /// while listening along (that follows the host on this device).
  bool get canCast => !kIsWeb && !isChorusMember && !listeningAlong;

  Stream<CastDevice> scanCastDevices() => CastDiscovery.scan();

  Duration _castLastPos = Duration.zero;

  /// Move playback to [d]: the local engine pauses and the receiver loads the
  /// current track (at the current position) plus what comes next.
  Future<void> startCasting(CastDevice d) async {
    if (!canCast) return;
    if (_previewing) return;
    final pos = _player.position;
    final wasPlaying = _player.playing;
    await cast.connect(d); // throws on failure; the picker shows the error
    _castLocalIdx = _player.currentIndex; // baseline for notification next/prev
    try {
      if (_player.playing) await _player.pause();
    } catch (_) {}
    _updateFadeTimer();
    if (_queue.isNotEmpty) _castLoadFrom(_index, position: pos, autoplay: wasPlaying);
    _castTicker?.cancel();
    _castTicker = Timer.periodic(const Duration(milliseconds: 500), (_) {
      if (!casting) return;
      _castLastPos = cast.position;
      _onPlayhead(_castLastPos, playing: cast.playing);
    });
    notifyListeners();
  }

  /// Stop casting and pick up locally at the receiver's position ([resume]:
  /// keep playing if the receiver was playing).
  Future<void> stopCasting({bool resume = true}) async {
    if (cast.device == null) return;
    final pos = cast.position;
    final wasPlaying = cast.playing;
    _castTicker?.cancel();
    _castTicker = null;
    _castSyncTimer?.cancel();
    _castSyncSig = '';
    await cast.disconnect(stopApp: true);
    await _resumeLocalAfterCast(pos, wasPlaying && resume);
  }

  Future<void> _resumeLocalAfterCast(Duration pos, bool play) async {
    if (_source != null && _queue.isNotEmpty && !isChorusMember) {
      try {
        await _player.seek(pos, index: _index);
        _lastApplied = -1;
        _applyVolume();
        if (play) _player.play();
      } catch (e) {
        debugPrint('resume after cast failed: $e');
      }
    }
    _updateFadeTimer();
    notifyListeners();
  }

  /// The receiver can't decode everything a library holds (e.g. FLAC above
  /// 96 kHz, ALAC, WMA): those are sent transcoded to MP3 320 by the server.
  /// Formats it plays natively go as the original file.
  CastItem _castItem(Track t) {
    final ct = nativeCastType(t.format, t.bitrate);
    return CastItem(
      trackId: t.id,
      url: ct != null
          ? api.streamUrl(t.id)
          : api.transcodedStreamUrl(t.id, format: 'mp3', bitrate: 320),
      contentType: ct ?? 'audio/mpeg',
      title: t.title,
      artist: t.artistName,
      album: t.albumTitle,
      imageUrl: api.trackCoverUrl(t.id),
      durationSecs: t.duration,
      transcoded: ct == null,
    );
  }

  /// Load our queue from [i] (plus up to 9 upcoming tracks) on the receiver.
  void _castLoadFrom(int i, {Duration position = Duration.zero, bool autoplay = true}) {
    if (!casting || i < 0 || i >= _queue.length) return;
    final end = math.min(i + _castWindow, _queue.length);
    _castSyncSig = '${_queue[i].id}|${[for (var k = i + 1; k < end; k++) _queue[k].id].join(',')}';
    cast.load([for (var k = i; k < end; k++) _castItem(_queue[k])],
        position: position, autoplay: autoplay, repeatSingle: _player.loopMode == LoopMode.one);
  }

  void _castJumpTo(int i, {Duration position = Duration.zero}) {
    if (i < 0 || i >= _queue.length) return;
    final changed = i != _index;
    _index = i;
    if (changed) _onTrackStarted();
    _castLoadFrom(i, position: position);
    notifyListeners();
    _broadcastChorus();
    _saveSession();
  }

  // Keep the receiver's upcoming items equal to ours (add / remove / reorder /
  // shuffle / autoplay picks / the window moving on), without interrupting the
  // current track. Driven from notifyListeners, debounced.
  static const _castWindow = 10;
  Timer? _castSyncTimer;
  String _castSyncSig = '';

  @override
  void notifyListeners() {
    super.notifyListeners();
    if (casting) _scheduleCastSync();
  }

  void _scheduleCastSync() {
    if (_index < 0 || _index >= _queue.length) return;
    final end = math.min(_index + _castWindow, _queue.length);
    final sig = '${_queue[_index].id}|${[for (var k = _index + 1; k < end; k++) _queue[k].id].join(',')}';
    if (sig == _castSyncSig) return;
    _castSyncTimer?.cancel();
    _castSyncTimer = Timer(const Duration(milliseconds: 700), () {
      if (!casting || _index >= _queue.length) return;
      // Only once the receiver is on our current track (a load may be landing).
      if (cast.currentTrackId != _queue[_index].id) return;
      final e = math.min(_index + _castWindow, _queue.length);
      _castSyncSig =
          '${_queue[_index].id}|${[for (var k = _index + 1; k < e; k++) _queue[k].id].join(',')}';
      unawaited(cast.syncUpcoming([for (var k = _index + 1; k < e; k++) _castItem(_queue[k])]));
    });
  }

  void _onCastTrackChanged(String id) {
    if (!casting || current?.id == id) return;
    final next = _index + 1;
    if (next < _queue.length && _queue[next].id == id) {
      _index = next;
      _onTrackStarted();
      notifyListeners();
      _broadcastChorus();
      _saveSession();
      return;
    }
    // The receiver's preloaded items went stale (the queue was edited while
    // casting): realign it to what actually comes next here.
    if (next < _queue.length) {
      _castJumpTo(next);
    } else {
      cast.pause();
    }
  }

  void _onCastQueueFinished() {
    if (!casting) return;
    if (_index + 1 < _queue.length) {
      _castJumpTo(_index + 1);
    } else if (_player.loopMode == LoopMode.all && _queue.isNotEmpty) {
      _castJumpTo(0);
    } else {
      notifyListeners();
    }
  }

  /// The session dropped (app closed on the TV, Wi-Fi lost): stay paused here at
  /// the receiver's last position.
  void _onCastLost() {
    _castTicker?.cancel();
    _castTicker = null;
    _castSyncTimer?.cancel();
    _castSyncSig = '';
    _resumeLocalAfterCast(_castLastPos, false);
  }

  // ---- Lyrics ----
  Future<void> _loadLyrics() async {
    _lyrics = null;
    notifyListeners();
    final t = current;
    if (t == null) {
      _lyricsForId = null;
      return;
    }
    _lyricsForId = t.id;
    // Offline / downloaded: use the lyrics saved alongside the download so they
    // show with no connection. Online tracks fall through to the server fetch.
    final local = downloads.localLyrics(t.id);
    if (local != null) {
      _lyrics = local;
      notifyListeners();
      return;
    }
    try {
      final l = await api.lyrics(t.id);
      downloads.saveLyrics(t.id, l); // downloaded track → keep a copy for offline
      if (current?.id == t.id) {
        _lyrics = l;
        notifyListeners();
      }
    } catch (_) {
      // Unreachable (e.g. offline with no saved copy): show "No lyrics" instead
      // of an endless "Loading lyrics…".
      if (current?.id == t.id) {
        _lyrics = Lyrics();
        notifyListeners();
      }
    }
  }

  // ---- Stall recovery (cutout mitigation) ----
  // Runs every 4s. Detects two failure modes that otherwise require a manual
  // rewind/pause/play to recover, and reloads the stream automatically:
  //   • ready + position frozen  → a silent mid-track cutout (recover after ~8s)
  //   • buffering + position frozen → the stream stalled / connection dropped and
  //     never resumes (recover after ~16s, allowing for genuinely slow networks)
  void _checkStall() {
    if (_previewing) return; // a preview isn't the saved queue — never "recover" it
    if (isChorusMember) return; // members have no local audio to watch
    if (casting) return; // the receiver plays; the local engine is parked
    if (listenHostId != null) return; // playback is host-driven while following
    final t = current;
    if (t == null || _recovering) return;
    final isStreaming = downloads.localPath(t.id) == null;
    if (!isStreaming) {
      _frozenTicks = 0;
      _lastPos = _player.position;
      return;
    }
    final st = _player.processingState;

    // Only a session we're actively trying to play can "stall". If we're not
    // playing — a user pause, or a freshly restored session that was never started
    // — there is nothing to recover. This guard MUST come before the idle branch
    // below: the desktop (media_kit) backend reports a restored, paused,
    // not-yet-played source as `idle`, which would otherwise be mistaken for a dead
    // stream and "recovered" into playback a few seconds after launch (the auto-play
    // bug). `.playing` reflects the user's play/pause intent, so a stream that dies
    // mid-playback still reads playing == true and is recovered correctly.
    if (!_player.playing) {
      _frozenTicks = 0;
      _lastPos = _player.position;
      return;
    }

    // HARD STOP: a dropped/failed stream surfaces on the desktop (media_kit)
    // backend as `idle` with the track still loaded — playback just dies and never
    // resumes (switch-track / rewind+play was the only way back). We're actively
    // playing (guarded above), so idle == a dead stream → reload it.
    if (st == ProcessingState.idle) {
      _frozenTicks++;
      if (_frozenTicks >= 2) {
        _recoverStream();
        return;
      }
      _lastPos = _player.position;
      return;
    }

    // SILENT CUTOUT / SLOW STALL: still "playing" but the position is frozen.
    final progressing = _player.position != _lastPos;
    if (st == ProcessingState.ready || st == ProcessingState.buffering) {
      if (!progressing) {
        _frozenTicks++;
        final limit = st == ProcessingState.buffering ? 4 : 2; // ~16s vs ~8s
        if (_frozenTicks >= limit) {
          _recoverStream();
          return;
        }
      } else {
        _frozenTicks = 0;
      }
    } else {
      _frozenTicks = 0;
    }
    _lastPos = _player.position;
  }

  Future<void> _recoverStream() async {
    if (_recovering || _queue.isEmpty) return;
    _recovering = true;
    _frozenTicks = 0;
    // On an errored/idle backend the live position can read 0; fall back to the
    // last position we observed so we resume at the cutout, not the track start.
    final at = _player.position > _lastPos ? _player.position : _lastPos;
    final idx = _index;
    debugPrint('player: stream stalled — recovering at $at');
    try {
      // Rebuilt URLs carry the current media token; renew it first if needed.
      await api.ensureMediaToken().timeout(const Duration(seconds: 5), onTimeout: () {});
      _source = ConcatenatingAudioSource(children: _queue.map(_sourceFor).toList());
      await _player.setAudioSource(_source!, initialIndex: idx, initialPosition: at);
      await _player.play();
    } catch (e) {
      debugPrint('recover failed: $e');
    } finally {
      _recovering = false;
    }
  }

  // ---- Resume persistence ----
  Future<void> _saveSession() async {
    if (_previewing || _queue.isEmpty) return;
    try {
      final p = await SharedPreferences.getInstance();
      await p.setString(
        _kSession,
        jsonEncode({
          'queue': _queue.map((t) => t.toJson()).toList(),
          'userQ': _userQ,
          'autoQ': [for (final t in _queue) _autoItems.contains(t)],
          'index': _index,
          'position': _ownPosition.inMilliseconds,
        }),
      );
    } catch (_) {}
  }

  /// Restore the last session paused at its saved position (call on startup).
  Future<void> restoreSession() async {
    if (_restored) return; // idempotent: called from the constructor and the UI
    _restored = true;
    try {
      final p = await SharedPreferences.getInstance();
      final raw = p.getString(_kSession);
      if (raw == null) {
        debugPrint('[AA] restoreSession: no saved session');
        return;
      }
      final data = jsonDecode(raw) as Map<String, dynamic>;
      final tracks = (data['queue'] as List).map((e) => Track.fromJson(e)).toList();
      if (tracks.isEmpty) return;
      _queue = tracks;
      final savedFlags = (data['userQ'] as List?)?.cast<bool>();
      _userQ
        ..clear()
        ..addAll(savedFlags != null && savedFlags.length == _queue.length
            ? savedFlags
            : List.filled(_queue.length, false));
      final autoFlags = (data['autoQ'] as List?)?.cast<bool>();
      _autoItems.clear();
      if (autoFlags != null && autoFlags.length == _queue.length) {
        for (var i = 0; i < _queue.length; i++) {
          if (autoFlags[i]) _autoItems.add(_queue[i]);
        }
      }
      // The context for restore is the non-user-queued tracks, in queue order.
      _contextOriginal = [
        for (var i = 0; i < _queue.length; i++)
          if (!_userQ[i]) _queue[i]
      ];
      _index = (data['index'] as int?) ?? 0;
      if (_index < 0 || _index >= _queue.length) _index = 0;
      final posMs = (data['position'] as int?) ?? 0;
      _beginPlay();
      _loadLyrics();
      _applyVolume();
      notifyListeners();
      _source = ConcatenatingAudioSource(children: _queue.map(_sourceFor).toList());
      await _player.setAudioSource(
        _source!,
        initialIndex: _index,
        initialPosition: Duration(milliseconds: posMs),
        preload: false,
      );
      // Always start paused on (re)launch, even if the last session was playing —
      // the user resumes explicitly. Pause defensively in case a backend would
      // otherwise auto-start on setAudioSource.
      await _player.pause();
      // Android: publish the restored (paused) session to the media session so
      // the notification and a connected car's media card show the last-played
      // song + saved progress immediately — no audio is loaded until the user
      // presses play. (just_audio's platform player doesn't exist yet with
      // preload:false, so this is the only path that reaches the session.)
      if (!kIsWeb && Platform.isAndroid) {
        setMediaBrowsingNowPlaying(
          item: _mediaItemFor(_queue[_index]),
          queue: _queue.map(_mediaItemFor).toList(),
          index: _index,
          position: Duration(milliseconds: posMs),
        );
      }
      debugPrint('[AA] restoreSession: restored ${_queue.length} tracks at index $_index (paused)');
    } catch (e) {
      debugPrint('restore failed: $e');
    }
  }

  @override
  void dispose() {
    _settings.removeListener(_onSettingsChanged);
    _fadeTimer?.cancel();
    _castTicker?.cancel();
    _castSyncTimer?.cancel();
    _volumeSaveTimer?.cancel();
    _xfade?.dispose();
    cast.removeListener(notifyListeners);
    cast.dispose();
    _watchdog?.cancel();
    _saveTimer?.cancel();
    _heartbeat?.cancel();
    _chorusTick?.cancel();
    _memberTicker?.cancel();
    _listenLooping = false;
    _listenGen++;
    _chorusLooping = false;
    _chorusGen++;
    positionTick.dispose();
    _player.dispose();
    super.dispose();
  }
}
