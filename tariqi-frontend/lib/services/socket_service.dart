import 'dart:async';
import 'dart:developer' as dev;

import 'package:flutter/widgets.dart';
import 'package:get/get.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;
import 'package:tariqi/const/app_config.dart';
import 'package:tariqi/controller/auth_controllers/auth_controller.dart';

enum SocketConnectionState {
  disconnected,
  connecting,
  connected,
  reconnecting,
  authFailed,
}

class SocketService extends GetxService with WidgetsBindingObserver {
  io.Socket? _socket;
  final Rx<SocketConnectionState> connectionState =
      SocketConnectionState.disconnected.obs;
  final RxString lastError = ''.obs;

  final Set<String> _joinedRideIds = <String>{};

  final StreamController<Map<String, dynamic>> _locationController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _locationSharingController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _chatMessageController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _chatStatusController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _rideStatusController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _rideCancelledController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _joinRequestController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _pinIssuedController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _pinVerifiedController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _callEventController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<void> _reconnectController =
      StreamController<void>.broadcast();

  Stream<Map<String, dynamic>> get locationUpdates =>
      _locationController.stream;
  Stream<Map<String, dynamic>> get locationSharingUpdates =>
      _locationSharingController.stream;
  Stream<Map<String, dynamic>> get chatMessages =>
      _chatMessageController.stream;
  Stream<Map<String, dynamic>> get chatMessageStatuses =>
      _chatStatusController.stream;
  Stream<Map<String, dynamic>> get rideStatusUpdates =>
      _rideStatusController.stream;
  Stream<Map<String, dynamic>> get rideCancellations =>
      _rideCancelledController.stream;
  Stream<Map<String, dynamic>> get incomingJoinRequests =>
      _joinRequestController.stream;
  Stream<Map<String, dynamic>> get pickupPinsIssued =>
      _pinIssuedController.stream;
  Stream<Map<String, dynamic>> get pickupPinsVerified =>
      _pinVerifiedController.stream;
  Stream<Map<String, dynamic>> get callEvents => _callEventController.stream;
  Stream<void> get onReconnected => _reconnectController.stream;

  bool get isConnected =>
      connectionState.value == SocketConnectionState.connected &&
      (_socket?.connected ?? false);

  @override
  void onInit() {
    super.onInit();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void onClose() {
    WidgetsBinding.instance.removeObserver(this);
    disconnect();
    _locationController.close();
    _locationSharingController.close();
    _chatMessageController.close();
    _chatStatusController.close();
    _rideStatusController.close();
    _rideCancelledController.close();
    _joinRequestController.close();
    _pinIssuedController.close();
    _pinVerifiedController.close();
    _callEventController.close();
    _reconnectController.close();
    super.onClose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      final auth =
          Get.isRegistered<AuthController>() ? Get.find<AuthController>() : null;
      if (auth != null && auth.isValidToken() && !isConnected) {
        connect(forceReconnect: true);
      }
    }
  }

  void connect({bool forceReconnect = false}) {
    final auth =
        Get.isRegistered<AuthController>() ? Get.find<AuthController>() : null;
    if (auth == null || !auth.isValidToken()) {
      connectionState.value = SocketConnectionState.disconnected;
      return;
    }

    if (_socket != null && !forceReconnect) {
      if (_socket!.connected) return;
      connectionState.value = SocketConnectionState.connecting;
      _socket!.connect();
      return;
    }

    if (_socket != null && forceReconnect) {
      _socket!.dispose();
      _socket = null;
    }

    connectionState.value = SocketConnectionState.connecting;
    lastError.value = '';

    final socket = io.io(
      AppConfig.socketUrl,
      io.OptionBuilder()
          .setTransports(['websocket'])
          .setAuth({'token': auth.token.value})
          .enableReconnection()
          .setReconnectionAttempts(999)
          .setReconnectionDelay(1000)
          .setReconnectionDelayMax(10000)
          .disableAutoConnect()
          .build(),
    );

    _bindListeners(socket);
    _socket = socket;
    socket.connect();
  }

  void _bindListeners(io.Socket socket) {
    socket.onConnect((_) {
      final wasReconnecting =
          connectionState.value == SocketConnectionState.reconnecting;
      connectionState.value = SocketConnectionState.connected;
      lastError.value = '';
      dev.log('SOCKET connected id=${socket.id}');

      // Rejoin active ride rooms after initial connect or reconnect
      for (final rideId in _joinedRideIds.toList()) {
        joinRide(rideId);
      }

      if (wasReconnecting) {
        _reconnectController.add(null);
      }
    });

    socket.onDisconnect((reason) {
      dev.log('SOCKET disconnected reason=$reason');
      if (connectionState.value != SocketConnectionState.authFailed) {
        connectionState.value = SocketConnectionState.reconnecting;
      }
    });

    socket.onReconnectAttempt((attempt) {
      dev.log('SOCKET reconnect attempt #$attempt');
      connectionState.value = SocketConnectionState.reconnecting;
    });

    socket.onReconnect((_) {
      connectionState.value = SocketConnectionState.connected;
      for (final rideId in _joinedRideIds.toList()) {
        joinRide(rideId);
      }
      _reconnectController.add(null);
    });

    socket.onConnectError((err) {
      final message = err?.toString() ?? 'Connection error';
      dev.log('SOCKET connect_error: $message');
      lastError.value = message;
      if (message.contains('UNAUTHORIZED')) {
        connectionState.value = SocketConnectionState.authFailed;
        socket.disconnect();
      } else {
        connectionState.value = SocketConnectionState.reconnecting;
      }
    });

    socket.on('location:updated', (data) {
      final map = _asMap(data);
      if (map != null) _locationController.add(map);
    });

    socket.on('location:sharing_updated', (data) {
      final map = _asMap(data);
      if (map != null) _locationSharingController.add(map);
    });

    socket.on('chat:new_message', (data) {
      final map = _asMap(data);
      if (map != null) _chatMessageController.add(map);
    });

    socket.on('chat:message_status', (data) {
      final map = _asMap(data);
      if (map != null) _chatStatusController.add(map);
    });

    socket.on('ride:status_updated', (data) {
      final map = _asMap(data);
      if (map != null) _rideStatusController.add(map);
    });

    socket.on('ride:cancelled', (data) {
      final map = _asMap(data);
      if (map != null) _rideCancelledController.add(map);
    });

    socket.on('join_request:new', (data) {
      final map = _asMap(data);
      if (map != null) _joinRequestController.add(map);
    });

    socket.on('pickup:pin_issued', (data) {
      final map = _asMap(data);
      if (map != null) _pinIssuedController.add(map);
    });

    socket.on('pickup:verified', (data) {
      final map = _asMap(data);
      if (map != null) _pinVerifiedController.add(map);
    });

    const callEventNames = [
      'call:incoming',
      'call:accepted',
      'call:rejected',
      'call:cancelled',
      'call:offer',
      'call:answer',
      'call:ice-candidate',
      'call:ended',
    ];
    for (final eventName in callEventNames) {
      socket.on(eventName, (data) {
        final map = _asMap(data);
        if (map != null) {
          _callEventController.add({
            'event': eventName,
            ...map,
          });
        }
      });
    }
  }

  Map<String, dynamic>? _asMap(dynamic data) {
    if (data is Map<String, dynamic>) return data;
    if (data is Map) return Map<String, dynamic>.from(data);
    return null;
  }

  void disconnect() {
    _joinedRideIds.clear();
    _socket?.disconnect();
    _socket?.dispose();
    _socket = null;
    connectionState.value = SocketConnectionState.disconnected;
  }

  Future<Map<String, dynamic>> emitWithAck(
    String event,
    dynamic payload, {
    Duration timeout = const Duration(seconds: 8),
  }) async {
    if (_socket == null || !_socket!.connected) {
      connect();
      if (_socket == null || !_socket!.connected) {
        return {
          'ok': false,
          'code': 'SOCKET_DISCONNECTED',
          'message': 'WebSocket is not connected',
        };
      }
    }

    final completer = Completer<Map<String, dynamic>>();
    final timer = Timer(timeout, () {
      if (!completer.isCompleted) {
        completer.complete({
          'ok': false,
          'code': 'ACK_TIMEOUT',
          'message': 'Server acknowledgement timed out',
        });
      }
    });

    try {
      _socket!.emitWithAck(
        event,
        payload,
        ack: (dynamic response) {
          timer.cancel();
          if (!completer.isCompleted) {
            final map = _asMap(response);
            completer.complete(
              map ?? {'ok': true, 'data': response},
            );
          }
        },
      );
    } catch (e) {
      timer.cancel();
      if (!completer.isCompleted) {
        completer.complete({
          'ok': false,
          'code': 'EMIT_FAILED',
          'message': e.toString(),
        });
      }
    }

    return completer.future;
  }

  Future<Map<String, dynamic>> joinRide(String rideId) async {
    if (rideId.isEmpty) {
      return {'ok': false, 'code': 'INVALID_RIDE_ID'};
    }
    _joinedRideIds.add(rideId);
    if (!isConnected) {
      connect();
      return {'ok': false, 'code': 'CONNECTING'};
    }
    return emitWithAck('ride:join', {'rideId': rideId});
  }

  Future<void> leaveRide(String rideId) async {
    if (rideId.isEmpty) return;
    _joinedRideIds.remove(rideId);
    if (isConnected) {
      await emitWithAck('ride:leave', {'rideId': rideId});
    }
  }
}
