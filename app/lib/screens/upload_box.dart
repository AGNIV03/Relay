import 'dart:async';
import 'dart:io' show Platform;

import 'package:desktop_drop/desktop_drop.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../api.dart';
import '../app_icons.dart';
import '../app_state.dart';
import '../feature_models.dart';
import '../theme.dart';

const _red = Color(0xFFEF4444);

bool get _isDesktop => !kIsWeb && (Platform.isWindows || Platform.isLinux || Platform.isMacOS);

/// Open the upload box: pick (or, on desktop, drop) audio files, watch them
/// upload, review each song (title, artist, album, cover, lyrics), heart or
/// remove it, then add the lot to the library. Uploaded songs wait on the
/// server for 24 hours, so the box can be closed and reopened.
///
/// [initialPaths] starts uploading those files straight away (a drop on the
/// Songs screen). Returns true when songs were added to the library.
Future<bool> showUploadBox(BuildContext context, {List<String> initialPaths = const []}) async {
  final bool? added;
  if (_isDesktop) {
    added = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) => Dialog(
        backgroundColor: kPanel,
        insetPadding: const EdgeInsets.all(24),
        clipBehavior: Clip.antiAlias,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720, maxHeight: 720),
          child: UploadBox(initialPaths: initialPaths),
        ),
      ),
    );
  } else {
    added = await Navigator.of(context, rootNavigator: true).push<bool>(MaterialPageRoute(
      fullscreenDialog: true,
      builder: (_) => UploadBox(initialPaths: initialPaths),
    ));
  }
  return added ?? false;
}

class _Pending {
  final String path;
  final String name;
  const _Pending(this.path, this.name);
}

class _Edit {
  final TextEditingController title, artist, album;
  _Edit(StagedItem i)
      : title = TextEditingController(text: i.title),
        artist = TextEditingController(text: i.artist),
        album = TextEditingController(text: i.album);

  bool dirty(StagedItem i) =>
      title.text.trim() != i.title || artist.text.trim() != i.artist || album.text.trim() != i.album;

  void dispose() {
    title.dispose();
    artist.dispose();
    album.dispose();
  }
}

class UploadBox extends StatefulWidget {
  final List<String> initialPaths;
  const UploadBox({super.key, this.initialPaths = const []});

  @override
  State<UploadBox> createState() => _UploadBoxState();
}

class _UploadBoxState extends State<UploadBox> {
  late final Api _api = context.read<Api>();

  List<StagedItem> _items = [];
  bool _loading = true;
  String? _loadError;
  bool _unsupported = false; // server predates the upload box

  // Upload queue (one file at a time, so the status bar is easy to read).
  final List<_Pending> _queue = [];
  bool _uploading = false;
  int _batchTotal = 0;
  int _batchDone = 0;
  String _currentName = '';
  double _currentFrac = 0;

  final List<UploadProblem> _problems = [];
  final Map<String, _Edit> _edits = {};
  final Map<String, Future<StagedLyrics>> _lyrics = {};
  String? _expanded;
  bool _committing = false;
  bool _addedAny = false;
  bool _dragging = false;
  bool _disposed = false;

  @override
  void initState() {
    super.initState();
    _load().then((_) {
      if (widget.initialPaths.isNotEmpty && !_unsupported) _addPaths(widget.initialPaths);
    });
  }

  @override
  void dispose() {
    _disposed = true;
    for (final e in _edits.values) {
      e.dispose();
    }
    super.dispose();
  }

  void _set(VoidCallback f) {
    if (mounted) setState(f);
  }

  Future<void> _load() async {
    _set(() {
      _loading = true;
      _loadError = null;
    });
    try {
      final items = await _api.stagedList();
      _set(() {
        _items = items;
        _loading = false;
      });
    } on ApiException catch (e) {
      _set(() {
        _loading = false;
        if (e.status == 404) {
          _unsupported = true;
        } else {
          _loadError = e.message;
        }
      });
    } catch (_) {
      _set(() {
        _loading = false;
        _loadError = "Couldn't reach the server";
      });
    }
  }

  // ---- Choosing files ----

  Future<void> _browse() async {
    final List<PlatformFile> files;
    try {
      files = await FilePicker.pickFiles(
        type: FileType.custom,
        allowedExtensions: Api.uploadExtensions,
      );
    } catch (e) {
      _snack("Couldn't open the file picker");
      return;
    }
    if (files.isEmpty) return;
    final pending = <_Pending>[];
    for (final f in files) {
      final p = f.path;
      if (p == null) {
        _problems.add(UploadProblem(f.name, "Couldn't read this file"));
      } else {
        pending.add(_Pending(p, f.name));
      }
    }
    _enqueue(pending);
  }

  void _addPaths(List<String> paths) => _enqueue([
        for (final p in paths) _Pending(p, p.split(RegExp(r'[\\/]')).last),
      ]);

  void _enqueue(List<_Pending> files) {
    final ok = <_Pending>[];
    for (final f in files) {
      if (Api.isUploadable(f.name)) {
        ok.add(f);
      } else {
        _problems.add(UploadProblem(f.name, 'Unsupported file type'));
      }
    }
    _set(() {
      _queue.addAll(ok);
      _batchTotal += ok.length;
    });
    if (!_uploading && _queue.isNotEmpty) unawaited(_pump());
  }

  Future<void> _pump() async {
    _uploading = true;
    while (_queue.isNotEmpty && !_disposed && !_unsupported) {
      final f = _queue.removeAt(0);
      var lastShown = -1;
      _set(() {
        _currentName = f.name;
        _currentFrac = 0;
      });
      try {
        final r = await _api.stageFile(f.path, f.name, onProgress: (sent, total) {
          if (total <= 0) return;
          final pct = (sent * 100) ~/ total;
          if (pct == lastShown) return; // repaint once per percent, not per 64KB
          lastShown = pct;
          _set(() => _currentFrac = sent / total);
        });
        _set(() {
          _items = [..._items, ...r.staged];
          _problems.addAll(r.problems);
        });
      } on ApiException catch (e) {
        if (e.status == 404) {
          _set(() => _unsupported = true);
        } else {
          _set(() => _problems.add(UploadProblem(f.name, e.message)));
        }
      } catch (_) {
        _set(() => _problems.add(UploadProblem(f.name, 'Upload failed. Check your connection.')));
      }
      _set(() => _batchDone++);
    }
    _uploading = false;
    _set(() {
      _queue.clear();
      _batchTotal = 0;
      _batchDone = 0;
      _currentName = '';
      _currentFrac = 0;
    });
  }

  // ---- Editing a staged song ----

  void _replace(StagedItem item) {
    _set(() => _items = [for (final i in _items) i.id == item.id ? item : i]);
  }

  _Edit _editFor(StagedItem i) => _edits.putIfAbsent(i.id, () => _Edit(i));

  /// Save the text fields of [item] when they differ. Returns false on failure.
  Future<bool> _save(StagedItem item) async {
    final e = _edits[item.id];
    if (e == null || !e.dirty(item)) return true;
    final title = e.title.text.trim();
    final artist = e.artist.text.trim();
    if (title.isEmpty || artist.isEmpty) {
      _snack('Title and artist cannot be empty');
      return false;
    }
    try {
      final updated =
          await _api.stagedEdit(item.id, title: title, artist: artist, album: e.album.text.trim());
      _lyrics.remove(item.id); // lyrics follow the title and artist
      e.album.text = updated.album;
      _replace(updated);
      return true;
    } catch (err) {
      _snack("Couldn't save ${item.name}: $err");
      return false;
    }
  }

  Future<void> _toggleLike(StagedItem item) async {
    try {
      _replace(await _api.stagedEdit(item.id, liked: !item.liked));
    } catch (e) {
      _snack("Couldn't update: $e");
    }
  }

  Future<void> _pickCover(StagedItem item) async {
    final PlatformFile? f;
    try {
      f = await FilePicker.pickFile(type: FileType.image);
    } catch (_) {
      _snack("Couldn't open the file picker");
      return;
    }
    if (f == null) return;
    try {
      _replace(await _api.stagedSetCover(item.id, await f.readAsBytes(), f.name));
    } catch (e) {
      _snack("Couldn't set the cover: $e");
    }
  }

  Future<void> _remove(StagedItem item) async {
    final before = _items;
    _set(() => _items = _items.where((i) => i.id != item.id).toList());
    try {
      await _api.stagedRemove(item.id);
      _edits.remove(item.id)?.dispose();
      _lyrics.remove(item.id);
    } catch (e) {
      _set(() => _items = before);
      _snack("Couldn't remove: $e");
    }
  }

  Future<void> _removeAll() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: kPanel,
        title: const Text('Remove all?'),
        content: Text('The ${_items.length} uploaded '
            'song${_items.length == 1 ? '' : 's'} will be deleted without being added.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('Remove all', style: TextStyle(color: _red)),
          ),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await _api.stagedRemoveAll();
      _set(() => _items = []);
    } catch (e) {
      _snack("Couldn't remove: $e");
    }
  }

  void _toggleExpanded(StagedItem item) {
    if (_expanded == item.id) {
      unawaited(_save(item));
      setState(() => _expanded = null);
      return;
    }
    final open = _items.where((i) => i.id == _expanded).firstOrNull;
    if (open != null) unawaited(_save(open));
    setState(() => _expanded = item.id);
  }

  // ---- Adding to the library ----

  Future<void> _commit() async {
    if (_committing || _items.isEmpty) return;
    setState(() => _committing = true);
    final appState = context.read<AppState>();
    try {
      for (final item in List.of(_items)) {
        if (!await _save(item)) return; // the snack bar says which one
      }
      final r = await _api.stagedCommit();
      if (r.added > 0) {
        _addedAny = true;
        unawaited(appState.reloadLiked());
      }
      List<StagedItem> left;
      try {
        left = await _api.stagedList();
      } catch (_) {
        left = _items.where((i) => !r.doneIds.contains(i.id)).toList();
      }
      if (!mounted) return;
      setState(() {
        _items = left;
        _problems.addAll(r.problems);
      });
      _snack('Added ${r.added} song${r.added == 1 ? '' : 's'}'
          '${r.duplicates > 0 ? ', ${r.duplicates} already in the library' : ''}'
          '${r.failed > 0 ? ', ${r.failed} failed' : ''}');
      if (left.isEmpty && r.problems.isEmpty && !_uploading) Navigator.of(context).pop(true);
    } catch (e) {
      _snack("Couldn't add the songs: $e");
    } finally {
      _set(() => _committing = false);
    }
  }

  Future<void> _close() async {
    if (_uploading) {
      final stop = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: kPanel,
          title: const Text('Stop uploading?'),
          content: const Text('Files that have not uploaded yet will be skipped. '
              'Songs already uploaded stay in the box for 24 hours.'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Keep uploading')),
            TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Stop')),
          ],
        ),
      );
      if (stop != true || !mounted) return;
    }
    Navigator.of(context).pop(_addedAny);
  }

  void _snack(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  // ---- UI ----

  @override
  Widget build(BuildContext context) {
    Widget body = Column(children: [
      _header(),
      if (_uploading) _statusBar(),
      Expanded(child: _content()),
      if (!_unsupported && _loadError == null && !_loading) _footer(),
    ]);
    if (_isDesktop) {
      body = DropTarget(
        enable: !_unsupported,
        onDragEntered: (_) => setState(() => _dragging = true),
        onDragExited: (_) => setState(() => _dragging = false),
        onDragDone: (d) {
          setState(() => _dragging = false);
          _addPaths([for (final f in d.files) f.path]);
        },
        child: DecoratedBox(
          position: DecorationPosition.foreground,
          decoration: BoxDecoration(
            border: Border.all(color: _dragging ? kAccent : Colors.transparent, width: 2),
          ),
          child: body,
        ),
      );
    }
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _close();
      },
      child: Scaffold(
        backgroundColor: _isDesktop ? kPanel : kBg,
        body: SafeArea(child: body),
      ),
    );
  }

  Widget _header() => Padding(
        padding: const EdgeInsets.fromLTRB(20, 12, 8, 8),
        child: Row(children: [
          const Expanded(
            child: Text('Upload songs', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          ),
          IconButton(tooltip: 'Close', onPressed: _close, icon: const Icon(LucideIcons.x, size: 20)),
        ]),
      );

  Widget _statusBar() {
    final n = (_batchDone + 1).clamp(1, _batchTotal == 0 ? 1 : _batchTotal);
    final overall = _batchTotal == 0 ? 0.0 : (_batchDone + _currentFrac) / _batchTotal;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 0, 20, 10),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(
            child: Text('Uploading $n of $_batchTotal: $_currentName',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13, color: kMuted)),
          ),
          Text('${(overall * 100).round()}%',
              style: const TextStyle(fontSize: 13, color: kAccent, fontWeight: FontWeight.w600)),
        ]),
        const SizedBox(height: 6),
        ClipRRect(
          borderRadius: BorderRadius.circular(4),
          child: LinearProgressIndicator(
            value: overall.clamp(0.0, 1.0),
            minHeight: 6,
            backgroundColor: kPanel2,
            color: kAccent,
          ),
        ),
      ]),
    );
  }

  Widget _content() {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_unsupported) {
      return const _Message(
        icon: Icons.cloud_off,
        text: 'This server does not have the upload box yet.\n'
            'Ask its admin to update the server to Relay 1.1 or later.',
      );
    }
    if (_loadError != null) {
      return _Message(
        icon: Icons.error_outline,
        text: _loadError!,
        action: TextButton(onPressed: _load, child: const Text('Try again')),
      );
    }
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
      children: [
        _picker(),
        if (_problems.isNotEmpty) _problemList(),
        for (final item in _items) _tile(item),
      ],
    );
  }

  Widget _picker() => Container(
        margin: const EdgeInsets.only(bottom: 12),
        padding: EdgeInsets.symmetric(vertical: _items.isEmpty ? 32 : 16, horizontal: 16),
        decoration: BoxDecoration(
          color: _dragging ? kAccent.withValues(alpha: 0.08) : kPanel2.withValues(alpha: 0.5),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: _dragging ? kAccent : kBorder),
        ),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Icon(LucideIcons.upload, size: _items.isEmpty ? 32 : 22, color: kMuted),
          const SizedBox(height: 8),
          Text(
            _isDesktop ? 'Drop audio files here, or' : 'Pick audio files from this device',
            textAlign: TextAlign.center,
            style: const TextStyle(color: kMuted),
          ),
          const SizedBox(height: 10),
          FilledButton.tonal(onPressed: _browse, child: const Text('Choose files')),
          const SizedBox(height: 8),
          const Text('MP3, FLAC, M4A, AAC, OGG, Opus or WAV',
              style: TextStyle(fontSize: 12, color: kMuted)),
        ]),
      );

  Widget _problemList() => Container(
        margin: const EdgeInsets.only(bottom: 12),
        padding: const EdgeInsets.fromLTRB(14, 8, 4, 10),
        decoration: BoxDecoration(
          color: _red.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: _red.withValues(alpha: 0.35)),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Expanded(
              child: Text(
                '${_problems.length} file${_problems.length == 1 ? ' was' : 's were'} not added',
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
            ),
            IconButton(
              tooltip: 'Dismiss',
              visualDensity: VisualDensity.compact,
              onPressed: () => setState(_problems.clear),
              icon: const Icon(LucideIcons.x, size: 18),
            ),
          ]),
          for (final p in _problems.take(30))
            Padding(
              padding: const EdgeInsets.only(right: 10, top: 2),
              child: Text('${p.name}: ${p.reason}',
                  style: const TextStyle(fontSize: 13, color: kMuted)),
            ),
          if (_problems.length > 30)
            Text('and ${_problems.length - 30} more',
                style: const TextStyle(fontSize: 13, color: kMuted)),
        ]),
      );

  Widget _cover(StagedItem item, double size) => ClipRRect(
        borderRadius: BorderRadius.circular(8),
        child: SizedBox(
          width: size,
          height: size,
          child: item.hasCover
              ? Image.network(
                  _api.stagedCoverUrl(item.id, item.coverVersion),
                  fit: BoxFit.cover,
                  cacheWidth: (size * 3).round(),
                  errorBuilder: (_, _, _) => const _NoCover(),
                )
              : const _NoCover(),
        ),
      );

  Widget _tile(StagedItem item) {
    final open = _expanded == item.id;
    final album = item.album.isEmpty || item.album == 'Unknown Album' ? '' : ' · ${item.album}';
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      decoration: BoxDecoration(
        color: kPanel2.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: open ? kAccent.withValues(alpha: 0.5) : kBorder),
      ),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: () => _toggleExpanded(item),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 8, 2, 8),
            child: Row(children: [
              _cover(item, 48),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(item.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 2),
                  Text('${item.artist}$album',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13, color: kMuted)),
                ]),
              ),
              IconButton(
                visualDensity: VisualDensity.compact,
                tooltip: item.liked ? 'Remove from Liked Songs' : 'Also add to Liked Songs',
                onPressed: () => _toggleLike(item),
                icon: Icon(LucideIcons.heart,
                    fill: item.liked ? 1 : 0, size: 20, color: item.liked ? kAccent : kMuted),
              ),
              IconButton(
                visualDensity: VisualDensity.compact,
                tooltip: open ? 'Done editing' : 'Edit details',
                onPressed: () => _toggleExpanded(item),
                icon: Icon(open ? LucideIcons.check : Icons.edit_outlined, size: 20, color: kMuted),
              ),
              IconButton(
                visualDensity: VisualDensity.compact,
                tooltip: 'Remove',
                onPressed: () => _remove(item),
                icon: const Icon(LucideIcons.x, size: 20, color: kMuted),
              ),
            ]),
          ),
        ),
        if (open) _editor(item),
      ]),
    );
  }

  Widget _editor(StagedItem item) {
    final e = _editFor(item);
    final lyrics = _lyrics.putIfAbsent(item.id, () => _api.stagedLyrics(item.id));
    InputDecoration deco(String label) => InputDecoration(labelText: label, isDense: true);
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Column(children: [
            InkWell(onTap: () => _pickCover(item), child: _cover(item, 96)),
            TextButton(onPressed: () => _pickCover(item), child: const Text('Change cover')),
          ]),
          const SizedBox(width: 12),
          Expanded(
            child: Column(children: [
              TextField(
                controller: e.title,
                decoration: deco('Title'),
                textInputAction: TextInputAction.next,
                onEditingComplete: () => _save(item),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: e.artist,
                decoration: deco('Artist'),
                textInputAction: TextInputAction.next,
                onEditingComplete: () => _save(item),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: e.album,
                decoration: deco('Album'),
                textInputAction: TextInputAction.done,
                onEditingComplete: () {
                  FocusScope.of(context).unfocus();
                  _save(item);
                },
              ),
            ]),
          ),
        ]),
        const SizedBox(height: 4),
        const Text('Lyrics', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: kMuted)),
        const SizedBox(height: 6),
        FutureBuilder<StagedLyrics>(
          future: lyrics,
          builder: (_, snap) {
            if (snap.connectionState != ConnectionState.done) {
              return const Text('Looking for lyrics…', style: TextStyle(fontSize: 13, color: kMuted));
            }
            final text = snap.data?.text;
            if (text == null) {
              return Text(
                snap.hasError ? "Couldn't check for lyrics" : 'No lyrics found for this title and artist',
                style: const TextStyle(fontSize: 13, color: kMuted),
              );
            }
            return Container(
              constraints: const BoxConstraints(maxHeight: 140),
              width: double.infinity,
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(color: kBg, borderRadius: BorderRadius.circular(8)),
              child: SingleChildScrollView(
                child: Text(text, style: const TextStyle(fontSize: 13, height: 1.45, color: kMuted)),
              ),
            );
          },
        ),
      ]),
    );
  }

  Widget _footer() {
    final n = _items.length;
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
      decoration: const BoxDecoration(border: Border(top: BorderSide(color: kBorder))),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        const Align(
          alignment: Alignment.centerLeft,
          child: Text(
            'Uploaded songs wait here for 24 hours. They join the library when you add them.',
            style: TextStyle(fontSize: 12, color: kMuted),
          ),
        ),
        const SizedBox(height: 8),
        Row(children: [
          if (n > 0)
            TextButton(
              onPressed: _committing ? null : _removeAll,
              child: const Text('Remove all', style: TextStyle(color: _red)),
            ),
          const Spacer(),
          FilledButton(
            onPressed: n == 0 || _committing || _uploading ? null : _commit,
            child: Text(_committing
                ? 'Adding…'
                : _uploading
                    ? 'Uploading…'
                    : n == 0
                        ? 'Add songs'
                        : 'Add $n song${n == 1 ? '' : 's'}'),
          ),
        ]),
      ]),
    );
  }
}

class _NoCover extends StatelessWidget {
  const _NoCover();
  @override
  Widget build(BuildContext context) => const ColoredBox(
        color: kPanel2,
        child: Center(child: Icon(LucideIcons.music2, color: kMuted, size: 22)),
      );
}

class _Message extends StatelessWidget {
  final IconData icon;
  final String text;
  final Widget? action;
  const _Message({required this.icon, required this.text, this.action});

  @override
  Widget build(BuildContext context) => Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Icon(icon, size: 36, color: kMuted),
            const SizedBox(height: 12),
            Text(text, textAlign: TextAlign.center, style: const TextStyle(color: kMuted)),
            ?action,
          ]),
        ),
      );
}
