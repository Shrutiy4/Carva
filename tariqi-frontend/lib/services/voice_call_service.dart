import 'dart:async';
import 'dart:developer' as dev;

import 'package:flutter/widgets.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:get/get.dart';
import 'package:tariqi/const/api_endpoints.dart';
import 'package:tariqi/const/routes/routes_names.dart';
import 'package:tariqi/services/socket_service.dart';
import 'package:tariqi/web_services/dio_config.dart';

enum CallUiState {
  idle,
  outgoingRinging,
  incomingRinging,
  connecting,
  connected,
  reconnecting,
  ended,
  failed,
}

class VoiceCallService extends GetxService with WidgetsBindingObserver {
  final DioClient _dioClient = DioClient();

  final Rx<CallUiState> callState = CallUiState.idle.obs;
  final RxString activeCallId = ''.obs;
  final RxString activeRideId = ''.obs;
  final RxString peerName = ''.obs;
  final RxString peerRole = ''.obs;
  final RxString errorMessage = ''.obs;
  final RxInt callDurationSeconds = 0.obs;
  final RxBool isMuted = false.obs;
  final RxBool isSpeakerOn = false.obs;

  RTCPeerConnection? _peerConnection;
  MediaStream? _localStream;
  MediaStream? _remoteStream;
  final List<RTCIceCandidate> _pendingRemoteCandidates = <RTCIceCandidate>[];
  bool _hasRemoteDescription = false;
  bool _isCaller = false;
  int _callGeneration = 0;
  List<Map<String, dynamic>> _iceServers = const [];
  String _iceTransportPolicy = 'all';

  StreamSubscription<Map<String, dynamic>>? _callEventsSub;
  StreamSubscription<void>? _reconnectSub;
  Timer? _durationTimer;

  SocketService? get _socket =>
      Get.isRegistered<SocketService>() ? Get.find<SocketService>() : null;

  bool get hasActiveOrRingingCall =>
      callState.value == CallUiState.outgoingRinging ||
      callState.value == CallUiState.incomingRinging ||
      callState.value == CallUiState.connecting ||
      callState.value == CallUiState.connected ||
      callState.value == CallUiState.reconnecting;

  @override
  void onInit() {
    super.onInit();
    WidgetsBinding.instance.addObserver(this);
    _callEventsSub = _socket?.callEvents.listen(_handleCallSocketEvent);
    _reconnectSub = _socket?.onReconnected.listen((_) => syncActiveCallState());
  }

  @override
  void onClose() {
    WidgetsBinding.instance.removeObserver(this);
    _callEventsSub?.cancel();
    _reconnectSub?.cancel();
    _durationTimer?.cancel();
    _cleanupPeerConnection();
    super.onClose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && activeRideId.value.isNotEmpty) {
      syncActiveCallState();
    }
  }

  Future<void> syncActiveCallState() async {
    final rideId = activeRideId.value;
    final callId = activeCallId.value;
    if (rideId.isEmpty || callId.isEmpty || !hasActiveOrRingingCall) return;

    try {
      final res = await _dioClient.client.get(ApiEndpoints.activeCall(rideId));
      if (res.statusCode == 200 && res.data is Map) {
        final active = res.data['activeCall'];
        if (active == null) {
          await _onCallTerminated(CallUiState.ended, 'Call ended');
        }
      }
    } catch (e) {
      dev.log('Active call sync failed: $e');
    }
  }

  Future<void> _handleCallSocketEvent(Map<String, dynamic> event) async {
    final name = event['event']?.toString() ?? '';
    switch (name) {
      case 'call:incoming':
        await _onIncomingCall(event);
        break;
      case 'call:accepted':
        await _onCallAccepted(event);
        break;
      case 'call:rejected':
        await _onCallTerminated(
          CallUiState.ended,
          event['endReason']?.toString() ?? 'Call declined',
        );
        break;
      case 'call:cancelled':
        await _onCallTerminated(CallUiState.ended, 'Call cancelled');
        break;
      case 'call:ended':
        await _onCallTerminated(
          CallUiState.ended,
          event['endReason']?.toString() ?? 'Call ended',
        );
        break;
      case 'call:offer':
        await _onRemoteOffer(event);
        break;
      case 'call:answer':
        await _onRemoteAnswer(event);
        break;
      case 'call:ice-candidate':
        await _onRemoteIceCandidate(event);
        break;
    }
  }

  Future<void> _resolveIceConfig(dynamic fromEvent, dynamic policyFromEvent) async {
    if (policyFromEvent is String &&
        (policyFromEvent == 'relay' || policyFromEvent == 'all')) {
      _iceTransportPolicy = policyFromEvent;
    }

    if (fromEvent is List) {
      _iceServers = fromEvent
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .toList();
      return;
    }

    try {
      final res = await _dioClient.client.get(ApiEndpoints.rtcConfig);
      if (res.statusCode == 200 && res.data is Map) {
        final policy = res.data['iceTransportPolicy']?.toString();
        if (policy == 'relay' || policy == 'all') {
          _iceTransportPolicy = policy!;
        }
        final servers = res.data['iceServers'];
        if (servers is List) {
          _iceServers = servers
              .whereType<Map>()
              .map((e) => Map<String, dynamic>.from(e))
              .toList();
          return;
        }
      }
    } catch (e) {
      dev.log('Failed to fetch RTC config: $e');
    }

    _iceServers = [
      {
        'urls': ['stun:stun.l.google.com:19302']
      }
    ];
  }

  Future<bool> initiateCall({
    required String rideId,
    String? targetUserId,
    String fallbackPeerName = 'Participant',
  }) async {
    if (hasActiveOrRingingCall) {
      errorMessage.value = 'A call is already in progress';
      return false;
    }

    final socket = _socket;
    if (socket == null || !socket.isConnected) {
      errorMessage.value = 'Real-time connection unavailable for voice calling';
      callState.value = CallUiState.failed;
      return false;
    }

    _callGeneration += 1;
    errorMessage.value = '';
    _isCaller = true;
    activeRideId.value = rideId;
    peerName.value = fallbackPeerName;
    callDurationSeconds.value = 0;
    callState.value = CallUiState.outgoingRinging;

    // Verify microphone access before initiating signalling
    final micReady = await _ensureLocalAudioStream();
    if (!micReady) {
      await _onCallTerminated(
        CallUiState.failed,
        'Microphone permission is required for voice calling',
      );
      return false;
    }

    final ack = await socket.emitWithAck('call:initiate', {
      'rideId': rideId,
      if (targetUserId != null && targetUserId.isNotEmpty)
        'targetUserId': targetUserId,
    });

    if (ack['ok'] != true || ack['call'] is! Map) {
      await _onCallTerminated(
        CallUiState.failed,
        ack['message']?.toString() ?? 'Could not start call',
      );
      return false;
    }

    final call = Map<String, dynamic>.from(ack['call'] as Map);
    activeCallId.value = call['callId']?.toString() ?? '';
    final callee = call['callee'] is Map
        ? Map<String, dynamic>.from(call['callee'] as Map)
        : null;
    if (callee != null) {
      peerName.value = callee['name']?.toString() ?? fallbackPeerName;
      peerRole.value = callee['role']?.toString() ?? '';
    }
    await _resolveIceConfig(call['iceServers'], call['iceTransportPolicy']);

    if (Get.currentRoute != AppRoutesNames.voiceCallScreen) {
      Get.toNamed(AppRoutesNames.voiceCallScreen);
    }
    return true;
  }

  Future<void> _onIncomingCall(Map<String, dynamic> event) async {
    final callId = event['callId']?.toString() ?? '';
    if (callId.isEmpty) return;

    _callGeneration += 1;
    _isCaller = false;
    activeCallId.value = callId;
    activeRideId.value = event['rideId']?.toString() ?? '';
    final caller = event['caller'] is Map
        ? Map<String, dynamic>.from(event['caller'] as Map)
        : null;
    peerName.value = caller?['name']?.toString() ?? 'Tariqi User';
    peerRole.value = caller?['role']?.toString() ?? '';
    errorMessage.value = '';
    callDurationSeconds.value = 0;
    await _resolveIceConfig(event['iceServers'], event['iceTransportPolicy']);
    callState.value = CallUiState.incomingRinging;

    if (Get.currentRoute != AppRoutesNames.voiceCallScreen) {
      Get.toNamed(AppRoutesNames.voiceCallScreen);
    }
  }

  Future<void> acceptIncomingCall() async {
    if (activeCallId.value.isEmpty) return;
    callState.value = CallUiState.connecting;

    // Acquire microphone BEFORE telling the caller the call was accepted
    final micReady = await _ensureLocalAudioStream();
    if (!micReady) {
      final callId = activeCallId.value;
      await _socket?.emitWithAck('call:reject', {
        'callId': callId,
        'reason': 'microphone_permission_denied',
      });
      await _onCallTerminated(
        CallUiState.failed,
        'Microphone permission is required to accept the call',
      );
      return;
    }

    final ack = await _socket?.emitWithAck('call:accept', {
      'callId': activeCallId.value,
    });
    if (ack?['ok'] != true) {
      final reason = ack?['message']?.toString() ?? 'Failed to accept call';
      await _onCallTerminated(CallUiState.failed, reason);
      return;
    }

    final prepared = await _preparePeerConnection();
    if (!prepared) {
      await _socket?.emitWithAck('call:end', {
        'callId': activeCallId.value,
        'reason': 'webrtc_init_failed',
      });
      await _onCallTerminated(
        CallUiState.failed,
        'Could not initialize call audio',
      );
    }
  }

  Future<void> rejectIncomingCall() async {
    final callId = activeCallId.value;
    if (callId.isNotEmpty) {
      await _socket?.emitWithAck('call:reject', {
        'callId': callId,
        'reason': 'rejected',
      });
    }
    await _onCallTerminated(CallUiState.ended, 'Declined');
  }

  Future<void> cancelOutgoingCall() async {
    final callId = activeCallId.value;
    if (callId.isNotEmpty) {
      await _socket?.emitWithAck('call:cancel', {'callId': callId});
    }
    await _onCallTerminated(CallUiState.ended, 'Cancelled');
  }

  Future<void> endActiveCall() async {
    final callId = activeCallId.value;
    if (callId.isNotEmpty) {
      await _socket?.emitWithAck('call:end', {
        'callId': callId,
        'reason': 'hangup',
      });
    }
    await _onCallTerminated(CallUiState.ended, 'Call ended');
  }

  Future<void> _onCallAccepted(Map<String, dynamic> event) async {
    if (event['callId']?.toString() != activeCallId.value) return;
    callState.value = CallUiState.connecting;

    final prepared = await _preparePeerConnection();
    if (!prepared || _peerConnection == null) {
      await endActiveCall();
      return;
    }

    final offer = await _peerConnection!.createOffer({
      'offerToReceiveAudio': true,
      'offerToReceiveVideo': false,
    });
    await _peerConnection!.setLocalDescription(offer);

    await _socket?.emitWithAck('call:offer', {
      'callId': activeCallId.value,
      'sdp': {'type': offer.type, 'sdp': offer.sdp},
    });
  }

  Future<void> _onRemoteOffer(Map<String, dynamic> event) async {
    if (event['callId']?.toString() != activeCallId.value) return;
    final payload = event['payload'] is Map
        ? Map<String, dynamic>.from(event['payload'] as Map)
        : null;
    if (payload == null) return;

    final prepared = await _preparePeerConnection();
    if (!prepared || _peerConnection == null) return;

    await _peerConnection!.setRemoteDescription(
      RTCSessionDescription(
        payload['sdp']?.toString() ?? '',
        payload['type']?.toString() ?? 'offer',
      ),
    );
    _hasRemoteDescription = true;
    await _flushPendingIceCandidates();

    final answer = await _peerConnection!.createAnswer({
      'offerToReceiveAudio': true,
      'offerToReceiveVideo': false,
    });
    await _peerConnection!.setLocalDescription(answer);

    await _socket?.emitWithAck('call:answer', {
      'callId': activeCallId.value,
      'sdp': {'type': answer.type, 'sdp': answer.sdp},
    });
  }

  Future<void> _onRemoteAnswer(Map<String, dynamic> event) async {
    if (event['callId']?.toString() != activeCallId.value) return;
    final payload = event['payload'] is Map
        ? Map<String, dynamic>.from(event['payload'] as Map)
        : null;
    if (payload == null || _peerConnection == null) return;

    await _peerConnection!.setRemoteDescription(
      RTCSessionDescription(
        payload['sdp']?.toString() ?? '',
        payload['type']?.toString() ?? 'answer',
      ),
    );
    _hasRemoteDescription = true;
    await _flushPendingIceCandidates();
  }

  Future<void> _onRemoteIceCandidate(Map<String, dynamic> event) async {
    if (event['callId']?.toString() != activeCallId.value) return;
    final payload = event['payload'] is Map
        ? Map<String, dynamic>.from(event['payload'] as Map)
        : null;
    if (payload == null) return;

    final candidate = RTCIceCandidate(
      payload['candidate']?.toString() ?? '',
      payload['sdpMid']?.toString(),
      payload['sdpMLineIndex'] is int
          ? payload['sdpMLineIndex'] as int
          : int.tryParse(payload['sdpMLineIndex']?.toString() ?? ''),
    );

    if (!_hasRemoteDescription || _peerConnection == null) {
      _pendingRemoteCandidates.add(candidate);
      return;
    }

    await _peerConnection!.addCandidate(candidate);
  }

  Future<bool> _ensureLocalAudioStream() async {
    if (_localStream != null) return true;
    try {
      _localStream = await navigator.mediaDevices.getUserMedia({
        'audio': true,
        'video': false,
      });
      return true;
    } catch (e) {
      dev.log('Microphone capture failed: $e');
      return false;
    }
  }

  Future<bool> _preparePeerConnection() async {
    if (_peerConnection != null) return true;
    try {
      final micOk = await _ensureLocalAudioStream();
      if (!micOk || _localStream == null) return false;

      final pc = await createPeerConnection({
        'iceServers': _iceServers.isNotEmpty
            ? _iceServers
            : [
                {
                  'urls': ['stun:stun.l.google.com:19302']
                }
              ],
        'iceTransportPolicy': _iceTransportPolicy,
      });

      for (final track in _localStream!.getTracks()) {
        await pc.addTrack(track, _localStream!);
      }

      pc.onTrack = (RTCTrackEvent event) {
        if (event.streams.isNotEmpty) {
          _remoteStream = event.streams.first;
          _remoteStream?.getAudioTracks().forEach((track) {
            track.enabled = true;
          });
        }
      };

      pc.onIceCandidate = (RTCIceCandidate candidate) {
        if (candidate.candidate == null || activeCallId.value.isEmpty) return;
        _socket?.emitWithAck('call:ice-candidate', {
          'callId': activeCallId.value,
          'candidate': {
            'candidate': candidate.candidate,
            'sdpMid': candidate.sdpMid,
            'sdpMLineIndex': candidate.sdpMLineIndex,
          },
        });
      };

      pc.onConnectionState = (RTCPeerConnectionState state) {
        dev.log('WEBRTC connection state=$state');
        if (state == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
          callState.value = CallUiState.connected;
          _startDurationTimer();
        } else if (state ==
            RTCPeerConnectionState.RTCPeerConnectionStateDisconnected) {
          if (callState.value == CallUiState.connected) {
            callState.value = CallUiState.reconnecting;
          }
        } else if (state ==
            RTCPeerConnectionState.RTCPeerConnectionStateFailed) {
          if (activeCallId.value.isNotEmpty) {
            errorMessage.value = 'Audio connection failed';
            endActiveCall();
          }
        }
      };

      _peerConnection = pc;
      await Helper.setSpeakerphoneOn(isSpeakerOn.value);
      return true;
    } catch (e) {
      dev.log('WebRTC setup error: $e');
      return false;
    }
  }

  Future<void> _flushPendingIceCandidates() async {
    if (_peerConnection == null || !_hasRemoteDescription) return;
    final candidates = List<RTCIceCandidate>.from(_pendingRemoteCandidates);
    _pendingRemoteCandidates.clear();
    for (final candidate in candidates) {
      await _peerConnection!.addCandidate(candidate);
    }
  }

  void _startDurationTimer() {
    _durationTimer?.cancel();
    _durationTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      callDurationSeconds.value += 1;
    });
  }

  void toggleMute() {
    isMuted.value = !isMuted.value;
    _localStream?.getAudioTracks().forEach((track) {
      track.enabled = !isMuted.value;
    });
  }

  Future<void> toggleSpeaker() async {
    isSpeakerOn.value = !isSpeakerOn.value;
    try {
      await Helper.setSpeakerphoneOn(isSpeakerOn.value);
    } catch (_) {}
  }

  Future<void> _onCallTerminated(CallUiState finalState, String reason) async {
    final terminatedGen = _callGeneration;
    _durationTimer?.cancel();
    _durationTimer = null;
    await _cleanupPeerConnection();
    errorMessage.value = finalState == CallUiState.failed ? reason : '';
    callState.value = finalState;
    activeCallId.value = '';
    activeRideId.value = '';
    _isCaller = false;
    isMuted.value = false;
    isSpeakerOn.value = false;

    Future.delayed(const Duration(milliseconds: 900), () {
      if (_callGeneration != terminatedGen) return;
      if (callState.value == CallUiState.ended ||
          callState.value == CallUiState.failed) {
        callState.value = CallUiState.idle;
        callDurationSeconds.value = 0;
        if (Get.currentRoute == AppRoutesNames.voiceCallScreen) {
          Get.back();
        }
      }
    });
  }

  Future<void> _cleanupPeerConnection() async {
    _hasRemoteDescription = false;
    _pendingRemoteCandidates.clear();
    try {
      await Helper.setSpeakerphoneOn(false);
    } catch (_) {}
    try {
      _remoteStream?.getTracks().forEach((track) => track.stop());
      await _remoteStream?.dispose();
    } catch (_) {}
    _remoteStream = null;
    try {
      _localStream?.getTracks().forEach((track) => track.stop());
      await _localStream?.dispose();
    } catch (_) {}
    _localStream = null;
    try {
      await _peerConnection?.close();
    } catch (_) {}
    _peerConnection = null;
  }

  bool get isCaller => _isCaller;
}
