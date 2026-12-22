import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:tariqi/const/colors/app_colors.dart';
import 'package:tariqi/services/voice_call_service.dart';

class VoiceCallScreen extends StatelessWidget {
  const VoiceCallScreen({super.key});

  String _formatDuration(int totalSeconds) {
    final minutes = (totalSeconds ~/ 60).toString().padLeft(2, '0');
    final seconds = (totalSeconds % 60).toString().padLeft(2, '0');
    return '$minutes:$seconds';
  }

  String _statusLabel(CallUiState state, int durationSeconds) {
    switch (state) {
      case CallUiState.outgoingRinging:
        return 'Calling...';
      case CallUiState.incomingRinging:
        return 'Incoming voice call';
      case CallUiState.connecting:
        return 'Connecting audio...';
      case CallUiState.connected:
        return _formatDuration(durationSeconds);
      case CallUiState.reconnecting:
        return 'Reconnecting...';
      case CallUiState.ended:
        return 'Call ended';
      case CallUiState.failed:
        return 'Connection failed';
      case CallUiState.idle:
        return 'Ready';
    }
  }

  @override
  Widget build(BuildContext context) {
    final callService = Get.find<VoiceCallService>();

    return Scaffold(
      body: Container(
        decoration: const BoxDecoration(
          gradient: AppColors.authBackground,
        ),
        child: SafeArea(
          child: Obx(() {
            final state = callService.callState.value;
            final peerName = callService.peerName.value.isNotEmpty
                ? callService.peerName.value
                : 'Ride Participant';
            final errorMsg = callService.errorMessage.value;

            return Column(
              children: [
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      IconButton(
                        icon: const Icon(Icons.keyboard_arrow_down_rounded,
                            color: Colors.white, size: 28),
                        onPressed: () => Get.back(),
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 12, vertical: 6),
                        decoration: BoxDecoration(
                          color: Colors.white.withValues(alpha: 0.14),
                          borderRadius: BorderRadius.circular(20),
                        ),
                        child: const Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(Icons.lock_outline_rounded,
                                color: AppColors.accentMint, size: 14),
                            SizedBox(width: 6),
                            Text(
                              'In-App Encrypted Audio',
                              style: TextStyle(
                                color: Colors.white,
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 48),
                    ],
                  ),
                ),
                const Spacer(),
                Container(
                  width: 112,
                  height: 112,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: Colors.white.withValues(alpha: 0.15),
                    border: Border.all(
                      color: AppColors.accentCyan.withValues(alpha: 0.6),
                      width: 2.5,
                    ),
                  ),
                  child: const Icon(
                    Icons.person_rounded,
                    size: 56,
                    color: Colors.white,
                  ),
                ),
                const SizedBox(height: 24),
                Text(
                  peerName,
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 26,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  _statusLabel(state, callService.callDurationSeconds.value),
                  style: TextStyle(
                    color: state == CallUiState.connected
                        ? AppColors.accentMint
                        : Colors.white70,
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if (errorMsg.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 24),
                    child: Text(
                      errorMsg,
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        color: Color(0xFFFCA5A5),
                        fontSize: 13,
                      ),
                    ),
                  ),
                ],
                const Spacer(),
                if (state == CallUiState.incomingRinging)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 48),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                      children: [
                        _roundAction(
                          icon: Icons.call_end_rounded,
                          label: 'Decline',
                          color: AppColors.error,
                          onTap: callService.rejectIncomingCall,
                        ),
                        _roundAction(
                          icon: Icons.call_rounded,
                          label: 'Accept',
                          color: AppColors.success,
                          onTap: callService.acceptIncomingCall,
                        ),
                      ],
                    ),
                  )
                else
                  Padding(
                    padding: const EdgeInsets.only(bottom: 48),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                      children: [
                        _roundAction(
                          icon: callService.isMuted.value
                              ? Icons.mic_off_rounded
                              : Icons.mic_rounded,
                          label: callService.isMuted.value ? 'Unmute' : 'Mute',
                          color: callService.isMuted.value
                              ? AppColors.warning
                              : Colors.white.withValues(alpha: 0.18),
                          onTap: callService.toggleMute,
                        ),
                        _roundAction(
                          icon: Icons.call_end_rounded,
                          label: state == CallUiState.outgoingRinging
                              ? 'Cancel'
                              : 'End',
                          color: AppColors.error,
                          onTap: () {
                            if (state == CallUiState.outgoingRinging) {
                              callService.cancelOutgoingCall();
                            } else {
                              callService.endActiveCall();
                            }
                          },
                        ),
                        _roundAction(
                          icon: callService.isSpeakerOn.value
                              ? Icons.volume_up_rounded
                              : Icons.hearing_rounded,
                          label: 'Speaker',
                          color: callService.isSpeakerOn.value
                              ? AppColors.primaryBlue
                              : Colors.white.withValues(alpha: 0.18),
                          onTap: callService.toggleSpeaker,
                        ),
                      ],
                    ),
                  ),
              ],
            );
          }),
        ),
      ),
    );
  }

  Widget _roundAction({
    required IconData icon,
    required String label,
    required Color color,
    required VoidCallback onTap,
  }) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(36),
          child: Container(
            width: 68,
            height: 68,
            decoration: BoxDecoration(
              color: color,
              shape: BoxShape.circle,
            ),
            child: Icon(icon, color: Colors.white, size: 30),
          ),
        ),
        const SizedBox(height: 10),
        Text(
          label,
          style: const TextStyle(
            color: Colors.white70,
            fontSize: 13,
            fontWeight: FontWeight.w600,
          ),
        ),
      ],
    );
  }
}
