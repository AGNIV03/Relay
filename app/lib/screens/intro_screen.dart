import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api.dart';
import '../theme.dart';
import 'about_screen.dart';
import 'login_screen.dart';

const _kIntroSeen = 'intro_seen';

/// What a signed-out user sees: a short, skippable introduction the first time
/// the app is opened (before any server was ever entered), then the sign-in
/// screen. Someone who already has a server saved goes straight to sign-in.
class FirstRunGate extends StatefulWidget {
  const FirstRunGate({super.key});
  @override
  State<FirstRunGate> createState() => _FirstRunGateState();
}

class _FirstRunGateState extends State<FirstRunGate> {
  bool? _showIntro; // null while the saved flag loads

  @override
  void initState() {
    super.initState();
    final hasServer = context.read<Api>().baseUrl.isNotEmpty;
    if (hasServer) {
      _showIntro = false;
    } else {
      SharedPreferences.getInstance().then((p) {
        if (mounted) setState(() => _showIntro = !(p.getBool(_kIntroSeen) ?? false));
      }).catchError((_) {
        if (mounted) setState(() => _showIntro = false);
      });
    }
  }

  Future<void> _done() async {
    setState(() => _showIntro = false);
    try {
      (await SharedPreferences.getInstance()).setBool(_kIntroSeen, true);
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    return switch (_showIntro) {
      null => const Scaffold(body: SizedBox.shrink()),
      true => IntroScreen(onDone: _done),
      false => const LoginScreen(),
    };
  }
}

class _Page {
  final IconData icon;
  final String title;
  final String body;
  const _Page(this.icon, this.title, this.body);
}

const _pages = [
  _Page(
    Icons.library_music_outlined,
    'Your music, from your server',
    'Relay plays the music kept on a server that you or someone you know runs. '
        'It is not a music store. There are no ads and no tracking.',
  ),
  _Page(
    Icons.dns_outlined,
    'You need a server to sign in',
    'Ask the person who runs it for the server address and your username and password, '
        'or an invite code. No server yet? You can set up your own for free.',
  ),
  _Page(
    Icons.headphones_outlined,
    'Listen your way',
    'Download songs to play offline, follow synced lyrics, build playlists with friends '
        'and listen together in real time.',
  ),
];

class IntroScreen extends StatefulWidget {
  final VoidCallback onDone;
  const IntroScreen({super.key, required this.onDone});
  @override
  State<IntroScreen> createState() => _IntroScreenState();
}

class _IntroScreenState extends State<IntroScreen> {
  final _controller = PageController();
  int _page = 0;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _next() {
    if (_page >= _pages.length - 1) {
      widget.onDone();
    } else {
      _controller.nextPage(duration: const Duration(milliseconds: 250), curve: Curves.easeOut);
    }
  }

  @override
  Widget build(BuildContext context) {
    final last = _page == _pages.length - 1;
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 460),
            child: Column(children: [
              Align(
                alignment: Alignment.centerRight,
                child: Padding(
                  padding: const EdgeInsets.only(top: 4, right: 8),
                  child: TextButton(onPressed: widget.onDone, child: const Text('Skip')),
                ),
              ),
              Expanded(
                child: PageView.builder(
                  controller: _controller,
                  itemCount: _pages.length,
                  onPageChanged: (i) => setState(() => _page = i),
                  itemBuilder: (context, i) {
                    final p = _pages[i];
                    return SingleChildScrollView(
                      padding: const EdgeInsets.symmetric(horizontal: 32, vertical: 24),
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        if (i == 0)
                          const Image(
                              image: AssetImage('assets/logo.png'), width: 72, height: 72)
                        else
                          Container(
                            width: 88,
                            height: 88,
                            decoration: BoxDecoration(
                              color: kAccent.withValues(alpha: 0.12),
                              shape: BoxShape.circle,
                            ),
                            child: Icon(p.icon, size: 40, color: kAccent),
                          ),
                        const SizedBox(height: 28),
                        Text(p.title,
                            textAlign: TextAlign.center,
                            style: const TextStyle(fontSize: 22, fontWeight: FontWeight.bold)),
                        const SizedBox(height: 12),
                        Text(p.body,
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: kMuted, fontSize: 15, height: 1.5)),
                        if (i == 1)
                          Padding(
                            padding: const EdgeInsets.only(top: 12),
                            child: TextButton(
                              onPressed: () => openLink(context, '$kRepoUrl#readme'),
                              child: const Text('How to set up a server'),
                            ),
                          ),
                      ]),
                    );
                  },
                ),
              ),
              Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                for (var i = 0; i < _pages.length; i++)
                  AnimatedContainer(
                    duration: const Duration(milliseconds: 200),
                    margin: const EdgeInsets.symmetric(horizontal: 4),
                    width: i == _page ? 18 : 7,
                    height: 7,
                    decoration: BoxDecoration(
                      color: i == _page ? kAccent : kBorder,
                      borderRadius: BorderRadius.circular(4),
                    ),
                  ),
              ]),
              Padding(
                padding: const EdgeInsets.fromLTRB(24, 20, 24, 24),
                child: SizedBox(
                  width: double.infinity,
                  child: FilledButton(
                    onPressed: _next,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: Text(last ? 'Get started' : 'Next'),
                    ),
                  ),
                ),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
