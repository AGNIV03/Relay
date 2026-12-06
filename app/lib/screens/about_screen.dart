import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:package_info_plus/package_info_plus.dart';

import '../theme.dart';
import 'settings_screen.dart' show openInBrowser;

const kRepoUrl = 'https://github.com/AGNIV03/Relay';

/// Open [url] in the browser; if that fails, copy it so the user can paste it.
Future<void> openLink(BuildContext context, String url) async {
  final messenger = ScaffoldMessenger.of(context);
  if (await openInBrowser(url)) return;
  await Clipboard.setData(ClipboardData(text: url));
  messenger.showSnackBar(const SnackBar(content: Text('Link copied')));
}

/// Help and about: what Relay is, connecting to a server and fixing common
/// problems, where to report one, a privacy summary, licenses and the version.
/// Shown from Settings, and from the sign-in screen (no account needed).
class AboutScreen extends StatelessWidget {
  const AboutScreen({super.key});

  static final Future<PackageInfo> _info = PackageInfo.fromPlatform();

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Help and about')),
      body: SafeArea(
        top: false,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
          children: [
            const SizedBox(height: 8),
            const Center(
              child: Image(image: AssetImage('assets/logo.png'), width: 56, height: 56),
            ),
            const SizedBox(height: 8),
            const Center(
              child: Text('Relay', style: TextStyle(fontSize: 22, fontWeight: FontWeight.bold)),
            ),
            Center(
              child: FutureBuilder<PackageInfo>(
                future: _info,
                builder: (_, snap) => Text(
                  snap.hasData ? 'Version ${snap.data!.version} (${snap.data!.buildNumber})' : ' ',
                  style: const TextStyle(color: kMuted, fontSize: 13),
                ),
              ),
            ),
            const _Title('What Relay is'),
            const _Body(
              'Relay plays music from a server that you or someone you know runs. It is not a '
              'music store or a catalogue: it plays the songs that are on that server. Your '
              'library, playlists and listening history stay there.',
            ),
            const _Title('Getting connected'),
            _Panel(children: const [
              _Faq(
                'What do I need to sign in?',
                'Three things from whoever runs the server: its address (for example '
                    'https://music.example.com), a username and a password. If they sent you an '
                    'invite code instead, tap "Have an invite code?" on the sign-in screen to '
                    'create your own account.',
              ),
              _Faq(
                'I want to run my own server',
                'The server is free and open source. It runs with Docker on a home computer, a '
                    'NAS or a small rented server. The setup guide below walks through it.',
              ),
              _Faq(
                "It says it can't connect",
                'Check the address for typos, and that it starts with https:// (a server on '
                    'your home network may use http:// and a port, such as '
                    'http://192.168.1.50:4000). Make sure this device is online, then ask the '
                    'person who runs the server whether it is up.',
              ),
              _Faq(
                'My password is not accepted',
                'Usernames and passwords belong to the server, not to Relay, so only its admin '
                    'can reset yours. After several wrong tries the server makes you wait a few '
                    'minutes before trying again.',
              ),
              _Faq(
                'A song will not play, or stops',
                'Try another song first. If only one song fails, its file on the server is '
                    'probably damaged. If nothing plays, check your connection. On mobile data, '
                    'downloaded songs keep playing without a connection.',
              ),
              _Faq(
                'The app says I am offline',
                'Relay could not reach the server, so it shows only the songs you downloaded. '
                    'It reconnects when you tap Retry and the server answers again.',
              ),
            ]),
            const SizedBox(height: 10),
            _Panel(children: [
              _LinkTile(Icons.menu_book_outlined, 'Setup guide and troubleshooting',
                  'How to install and fix a server', '$kRepoUrl#readme'),
              _LinkTile(Icons.bug_report_outlined, 'Report a problem',
                  'Tell us what went wrong or suggest a feature', '$kRepoUrl/issues'),
            ]),
            const _Title('Privacy and security'),
            const _Body(
              'Relay has no ads, no analytics and no tracking. The app talks only to the server '
              'you signed in to. That server contacts outside services only to look up lyrics '
              'and, if you turn them on, for scrobbling and playlist import. Your password is '
              'never stored on this device; the app keeps a sign-in token that you can revoke '
              'from Settings with "Sign out of all devices". Friends see what you are playing '
              'only if you allow it under Privacy and sharing.',
            ),
            const SizedBox(height: 10),
            _Panel(children: [
              _LinkTile(Icons.shield_outlined, 'Security policy',
                  'How to report a vulnerability privately', '$kRepoUrl/blob/main/SECURITY.md'),
            ]),
            const _Title('Open source'),
            _Panel(children: [
              ListTile(
                leading: const Icon(Icons.description_outlined, size: 20),
                title: const Text('Open-source licenses'),
                subtitle: const Text('Software this app is built with'),
                onTap: () async {
                  final info = await _info;
                  if (!context.mounted) return;
                  showLicensePage(
                    context: context,
                    applicationName: 'Relay',
                    applicationVersion: info.version,
                    applicationIcon: const Padding(
                      padding: EdgeInsets.all(12),
                      child: Image(image: AssetImage('assets/logo.png'), width: 48, height: 48),
                    ),
                  );
                },
              ),
              _LinkTile(Icons.code, 'Source code', 'Relay is free software (AGPL-3.0)', kRepoUrl),
            ]),
          ],
        ),
      ),
    );
  }
}

class _Title extends StatelessWidget {
  final String text;
  const _Title(this.text);
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(4, 24, 4, 8),
        child: Text(text,
            style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: kMuted)),
      );
}

class _Body extends StatelessWidget {
  final String text;
  const _Body(this.text);
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4),
        child: Text(text, style: const TextStyle(height: 1.45)),
      );
}

class _Panel extends StatelessWidget {
  final List<Widget> children;
  const _Panel({required this.children});
  @override
  Widget build(BuildContext context) => Container(
        decoration: BoxDecoration(
          color: kPanel,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: kBorder),
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(mainAxisSize: MainAxisSize.min, children: children),
      );
}

class _Faq extends StatelessWidget {
  final String question;
  final String answer;
  const _Faq(this.question, this.answer);
  @override
  Widget build(BuildContext context) => Theme(
        // No divider lines above and below an open tile.
        data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
        child: ExpansionTile(
          title: Text(question, style: const TextStyle(fontSize: 15)),
          iconColor: kAccent,
          collapsedIconColor: kMuted,
          expandedAlignment: Alignment.centerLeft,
          childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
          children: [Text(answer, style: const TextStyle(color: kMuted, height: 1.45))],
        ),
      );
}

class _LinkTile extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;
  final String url;
  const _LinkTile(this.icon, this.title, this.subtitle, this.url);
  @override
  Widget build(BuildContext context) => ListTile(
        leading: Icon(icon, size: 20),
        title: Text(title),
        subtitle: Text(subtitle),
        trailing: const Icon(Icons.open_in_new, size: 16, color: kMuted),
        onTap: () => openLink(context, url),
      );
}
