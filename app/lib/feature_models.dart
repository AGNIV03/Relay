// Data models for the newer endpoints (search groups, scrobbling accounts,
// playlist import, per-file upload results). Kept apart from models.dart so the
// core DTOs stay small.
import 'models.dart';

/// A playlist hit from the grouped search (the user's own, collaborative and
/// public playlists matching by name).
class PlaylistHit {
  final String id;
  final String name;
  final int trackCount;
  final String? ownerName;
  PlaylistHit({required this.id, required this.name, this.trackCount = 0, this.ownerName});

  factory PlaylistHit.fromJson(Map<String, dynamic> j) => PlaylistHit(
        id: j['id'] as String,
        name: j['name'] as String? ?? 'Playlist',
        trackCount: (j['trackCount'] ?? j['_count']?['tracks'] ?? 0) as int,
        ownerName: (j['ownerName'] ?? j['owner']?['username']) as String?,
      );
}

/// GET /api/search?q= → {tracks, albums, artists, playlists}.
class SearchResults {
  final List<Track> tracks;
  final List<Album> albums;
  final List<Artist> artists;
  final List<PlaylistHit> playlists;
  const SearchResults({
    this.tracks = const [],
    this.albums = const [],
    this.artists = const [],
    this.playlists = const [],
  });

  static const empty = SearchResults();

  bool get hasGroups => albums.isNotEmpty || artists.isNotEmpty || playlists.isNotEmpty;

  factory SearchResults.fromJson(Map<String, dynamic> j) {
    List<T> list<T>(String k, T Function(Map<String, dynamic>) f) => [
          for (final e in (j[k] as List?) ?? const [])
            if (e is Map) f(e.cast<String, dynamic>()),
        ];
    return SearchResults(
      tracks: list('tracks', Track.fromJson),
      albums: list('albums', Album.fromJson),
      artists: list('artists', Artist.fromJson),
      playlists: list('playlists', PlaylistHit.fromJson),
    );
  }
}

/// GET /api/scrobbling.
class ScrobblingStatus {
  final bool listenBrainzConnected;
  final String? listenBrainzUser;

  /// The custom ListenBrainz-compatible server in use; null = listenbrainz.org.
  final String? listenBrainzUrl;

  /// Why the server is refusing this account's listens (unverified email ...).
  final String? listenBrainzProblem;

  const ScrobblingStatus({
    this.listenBrainzConnected = false,
    this.listenBrainzUser,
    this.listenBrainzUrl,
    this.listenBrainzProblem,
  });

  factory ScrobblingStatus.fromJson(Map<String, dynamic> j) {
    final lb = (j['listenbrainz'] as Map?) ?? const {};
    final url = lb['url'];
    return ScrobblingStatus(
      listenBrainzConnected: lb['connected'] == true,
      listenBrainzUser: lb['username'] as String?,
      listenBrainzUrl: url is String && url.isNotEmpty ? url : null,
      listenBrainzProblem: lb['problem'] is String ? lb['problem'] as String : null,
    );
  }
}

/// POST /api/playlists/import result.
class ImportResult {
  final String playlistId;
  final int matched;
  final int total;
  final List<String> unmatched;
  ImportResult(
      {required this.playlistId, required this.matched, required this.total, required this.unmatched});

  factory ImportResult.fromJson(Map<String, dynamic> j) => ImportResult(
        playlistId: j['playlistId'] as String,
        matched: (j['matched'] ?? 0) as int,
        total: (j['total'] ?? 0) as int,
        unmatched: [for (final u in (j['unmatched'] as List?) ?? const []) '$u'],
      );
}

/// A song waiting in the upload box (GET /api/library/staged).
class StagedItem {
  final String id;
  final String name; // original file name
  final String title;
  final String artist;
  final String album;
  final int duration; // seconds
  final String? format;
  final int size;
  final bool liked;
  final bool hasCover;
  final int coverVersion;

  const StagedItem({
    required this.id,
    required this.name,
    required this.title,
    required this.artist,
    required this.album,
    this.duration = 0,
    this.format,
    this.size = 0,
    this.liked = false,
    this.hasCover = false,
    this.coverVersion = 0,
  });

  factory StagedItem.fromJson(Map<String, dynamic> j) => StagedItem(
        id: '${j['id']}',
        name: '${j['name'] ?? ''}',
        title: '${j['title'] ?? ''}',
        artist: '${j['artist'] ?? ''}',
        album: '${j['album'] ?? ''}',
        duration: (j['duration'] as num?)?.round() ?? 0,
        format: j['format'] as String?,
        size: (j['size'] as num?)?.toInt() ?? 0,
        liked: j['liked'] == true,
        hasCover: j['hasCover'] == true,
        coverVersion: (j['coverVersion'] as num?)?.toInt() ?? 0,
      );
}

/// A file that didn't make it into the upload box (or the library), and why.
class UploadProblem {
  final String name;
  final String reason;
  const UploadProblem(this.name, this.reason);
}

List<String> _names(Object? v) => [for (final n in (v as List?) ?? const []) '$n'];

/// POST /api/library/staged (and /finalize) result.
class StageResult {
  final List<StagedItem> staged;
  final List<UploadProblem> problems;
  const StageResult(this.staged, this.problems);

  factory StageResult.fromJson(Map<String, dynamic> j) {
    final problems = <UploadProblem>[
      for (final e in (j['rejected'] as List?) ?? const [])
        if (e is Map) UploadProblem('${e['name'] ?? ''}', '${e['reason'] ?? 'Rejected'}'),
    ];
    final seen = {for (final p in problems) p.name};
    for (final n in _names(j['duplicateNames'])) {
      problems.add(UploadProblem(n, 'Already in the library'));
    }
    for (final n in _names(j['failedNames'])) {
      if (!seen.contains(n)) problems.add(UploadProblem(n, "Couldn't be processed"));
    }
    return StageResult([
      for (final e in (j['staged'] as List?) ?? const [])
        if (e is Map) StagedItem.fromJson(e.cast<String, dynamic>()),
    ], problems);
  }
}

/// POST /api/library/staged/commit result.
class CommitResult {
  final int added;
  final int duplicates;
  final int failed;

  /// Ids of the staged songs that left the box (added, or dropped as duplicates).
  final Set<String> doneIds;
  final List<UploadProblem> problems;
  const CommitResult(this.added, this.duplicates, this.failed, this.doneIds, this.problems);

  factory CommitResult.fromJson(Map<String, dynamic> j) {
    final done = <String>{};
    final problems = <UploadProblem>[];
    for (final e in (j['results'] as List?) ?? const []) {
      if (e is! Map) continue;
      final status = '${e['status']}';
      if (status != 'failed') done.add('${e['id']}');
      if (status == 'duplicate') {
        problems.add(UploadProblem('${e['name'] ?? ''}', 'Already in the library'));
      } else if (status == 'failed') {
        problems.add(UploadProblem('${e['name'] ?? ''}', '${e['reason'] ?? "Couldn't be added"}'));
      }
    }
    return CommitResult((j['added'] as num?)?.toInt() ?? 0, (j['duplicates'] as num?)?.toInt() ?? 0,
        (j['failed'] as num?)?.toInt() ?? 0, done, problems);
  }
}

/// GET /api/library/staged/:id/lyrics.
class StagedLyrics {
  final String? plain;
  final String? synced;
  const StagedLyrics(this.plain, this.synced);

  factory StagedLyrics.fromJson(Map<String, dynamic> j) =>
      StagedLyrics(j['plain'] as String?, j['synced'] as String?);

  /// Readable text for a preview: plain lyrics, or the synced ones without
  /// their [mm:ss.xx] stamps. Null when there are none.
  String? get text {
    final p = plain?.trim() ?? '';
    if (p.isNotEmpty) return p;
    final s = (synced ?? '')
        .split('\n')
        .map((l) => l.replaceFirst(RegExp(r'^(\[[0-9:.]+\])+\s*'), ''))
        .join('\n')
        .trim();
    return s.isEmpty ? null : s;
  }
}
