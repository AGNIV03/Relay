// Upload box + scrobbling models: parsing of the server's responses.
import 'package:flutter_test/flutter_test.dart';
import 'package:stream_app/api.dart';
import 'package:stream_app/feature_models.dart';

void main() {
  group('Api.isUploadable', () {
    test('accepts the supported audio types in any case', () {
      for (final n in ['a.mp3', 'b.FLAC', 'c.m4a', 'd.aac', 'e.ogg', 'f.Opus', 'g.wav']) {
        expect(Api.isUploadable(n), isTrue, reason: n);
      }
    });
    test('rejects everything else', () {
      for (final n in ['a.txt', 'mp3', 'song.mp3.exe', 'cover.jpg', '', 'noext.']) {
        expect(Api.isUploadable(n), isFalse, reason: n);
      }
    });
  });

  group('StageResult', () {
    test('collects staged songs and every reason a file was refused', () {
      final r = StageResult.fromJson({
        'staged': [
          {'id': 's1', 'name': 'a.mp3', 'title': 'A', 'artist': 'X', 'album': 'Y',
            'duration': 12.6, 'size': 1000, 'liked': false, 'hasCover': true, 'coverVersion': 5},
        ],
        'duplicateNames': ['b.mp3'],
        'failedNames': ['c.mp3', 'd.mp3'],
        'rejected': [
          {'name': 'c.mp3', 'reason': 'No playable audio'},
        ],
      });
      expect(r.staged.single.id, 's1');
      expect(r.staged.single.duration, 13);
      expect(r.staged.single.hasCover, isTrue);
      expect(r.staged.single.liked, isFalse);
      expect({for (final p in r.problems) p.name: p.reason}, {
        'c.mp3': 'No playable audio', // the specific reason wins over "failed"
        'b.mp3': 'Already in the library',
        'd.mp3': "Couldn't be processed",
      });
    });
    test('tolerates missing lists', () {
      final r = StageResult.fromJson({});
      expect(r.staged, isEmpty);
      expect(r.problems, isEmpty);
    });
  });

  group('CommitResult', () {
    test('added and duplicate songs leave the box; failed ones stay', () {
      final r = CommitResult.fromJson({
        'added': 1,
        'duplicates': 1,
        'failed': 1,
        'results': [
          {'id': '1', 'name': 'a.mp3', 'status': 'added'},
          {'id': '2', 'name': 'b.mp3', 'status': 'duplicate'},
          {'id': '3', 'name': 'c.mp3', 'status': 'failed', 'reason': 'File is missing'},
        ],
      });
      expect(r.added, 1);
      expect(r.doneIds, {'1', '2'});
      expect(r.problems.map((p) => '${p.name}: ${p.reason}'),
          ['b.mp3: Already in the library', 'c.mp3: File is missing']);
    });
  });

  group('StagedLyrics.text', () {
    test('prefers plain lyrics', () {
      expect(const StagedLyrics('Hello\nworld', '[00:01.00]Hi').text, 'Hello\nworld');
    });
    test('strips time stamps from synced lyrics', () {
      expect(const StagedLyrics(null, '[00:01.00]One\n[00:02.50][00:09.00] Two').text, 'One\nTwo');
    });
    test('is null when there are none', () {
      expect(const StagedLyrics(null, null).text, isNull);
      expect(const StagedLyrics('  ', '').text, isNull);
    });
  });

  group('ScrobblingStatus', () {
    test('reads the ListenBrainz account and custom server', () {
      final s = ScrobblingStatus.fromJson({
        'listenbrainz': {'connected': true, 'username': 'ann', 'url': 'https://koito.example.com'},
        'lastfm': {'connected': false},
      });
      expect(s.listenBrainzConnected, isTrue);
      expect(s.listenBrainzUser, 'ann');
      expect(s.listenBrainzUrl, 'https://koito.example.com');
    });
    test('no custom server means listenbrainz.org', () {
      final s = ScrobblingStatus.fromJson({
        'listenbrainz': {'connected': true, 'username': null, 'url': null},
      });
      expect(s.listenBrainzUrl, isNull);
      expect(s.listenBrainzProblem, isNull);
      final refused = ScrobblingStatus.fromJson({
        'listenbrainz': {'connected': true, 'username': 'ann', 'problem': 'Email not verified'},
      });
      expect(refused.listenBrainzProblem, 'Email not verified');
      expect(const ScrobblingStatus().listenBrainzConnected, isFalse);
    });
  });
}
