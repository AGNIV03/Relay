import 'package:material_ui/material_ui.dart';
import '../app_icons.dart';
import '../theme.dart';

/// Shown in place of a list when loading it failed: says so (an endless
/// spinner or a false "empty" would not) and offers to try again.
class LoadFailed extends StatelessWidget {
  final VoidCallback onRetry;
  final String message;
  const LoadFailed({super.key, required this.onRetry, this.message = "Couldn't load this"});

  @override
  Widget build(BuildContext context) => Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(message, textAlign: TextAlign.center, style: const TextStyle(color: kMuted)),
            const SizedBox(height: 12),
            OutlinedButton.icon(
              onPressed: onRetry,
              icon: const Icon(LucideIcons.refreshCw, size: 16),
              label: const Text('Try again'),
            ),
          ]),
        ),
      );
}
