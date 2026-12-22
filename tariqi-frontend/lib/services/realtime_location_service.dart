import 'dart:async';
import 'dart:developer' as dev;

import 'package:geolocator/geolocator.dart';
import 'package:get/get.dart';
import 'package:latlong2/latlong.dart';
import 'package:tariqi/const/api_endpoints.dart';
import 'package:tariqi/services/socket_service.dart';
import 'package:tariqi/web_services/dio_config.dart';

class RealtimeLocationConfig {
  static const Duration minUpdateInterval = Duration(seconds: 3);
  static const double minDistanceMeters = 10.0;
  static const Duration staleThreshold = Duration(seconds: 20);
}

class RealtimeLocationService extends GetxService {
  final DioClient _dioClient = DioClient();

  StreamSubscription<Position>? _positionSub;
  Timer? _staleCheckTimer;

  String? _activeRideId;
  bool _isDriver = false;
  bool _sharingEnabled = false;

  DateTime? _lastSentAt;
  LatLng? _lastSentPoint;

  final Rxn<LatLng> peerLocation = Rxn<LatLng>();
  final Rxn<DateTime> peerUpdatedAt = Rxn<DateTime>();
  final RxBool isPeerLocationStale = false.obs;
  final RxString permissionError = ''.obs;

  SocketService? get _socket =>
      Get.isRegistered<SocketService>() ? Get.find<SocketService>() : null;

  Future<bool> ensurePermissions() async {
    try {
      final serviceEnabled = await Geolocator.isLocationServiceEnabled();
      if (!serviceEnabled) {
        permissionError.value = 'Location services are disabled';
        return false;
      }

      var permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        permission = await Geolocator.requestPermission();
      }
      if (permission == LocationPermission.denied ||
          permission == LocationPermission.deniedForever) {
        permissionError.value = permission == LocationPermission.deniedForever
            ? 'Location permission is permanently denied in settings'
            : 'Location permission denied';
        return false;
      }

      permissionError.value = '';
      return true;
    } catch (e) {
      permissionError.value = e.toString();
      return false;
    }
  }

  Future<void> startTrackingRide({
    required String rideId,
    required bool isDriver,
    bool sharingEnabled = true,
  }) async {
    if (rideId.isEmpty) return;

    _activeRideId = rideId;
    _isDriver = isDriver;
    _sharingEnabled = isDriver ? true : sharingEnabled;

    _startStalenessMonitor();
    await _socket?.joinRide(rideId);

    if (!_sharingEnabled) {
      await _stopPositionStream();
      return;
    }

    final hasPermission = await ensurePermissions();
    if (!hasPermission) return;

    await _stopPositionStream();

    _positionSub = Geolocator.getPositionStream(
      locationSettings: const LocationSettings(
        accuracy: LocationAccuracy.high,
        distanceFilter: 10,
      ),
    ).listen(
      (position) => _handlePosition(position),
      onError: (Object error) {
        dev.log('GPS stream error: $error');
      },
    );
  }

  Future<void> setPassengerSharingEnabled({
    required String rideId,
    required bool enabled,
  }) async {
    _sharingEnabled = enabled;
    if (!enabled) {
      await _stopPositionStream();
    } else if (_activeRideId == rideId) {
      await startTrackingRide(
        rideId: rideId,
        isDriver: _isDriver,
        sharingEnabled: true,
      );
    }
  }

  void recordPeerLocation(LatLng point, DateTime updatedAt) {
    peerLocation.value = point;
    peerUpdatedAt.value = updatedAt;
    isPeerLocationStale.value = DateTime.now().difference(updatedAt) >
        RealtimeLocationConfig.staleThreshold;
  }

  void _startStalenessMonitor() {
    _staleCheckTimer?.cancel();
    _staleCheckTimer = Timer.periodic(const Duration(seconds: 5), (_) {
      final updatedAt = peerUpdatedAt.value;
      if (updatedAt == null) return;
      isPeerLocationStale.value = DateTime.now().difference(updatedAt) >
          RealtimeLocationConfig.staleThreshold;
    });
  }

  Future<void> _handlePosition(Position position) async {
    final rideId = _activeRideId;
    if (rideId == null || rideId.isEmpty || !_sharingEnabled) return;

    if (position.latitude < -90 ||
        position.latitude > 90 ||
        position.longitude < -180 ||
        position.longitude > 180) {
      return;
    }

    final now = DateTime.now();
    final point = LatLng(position.latitude, position.longitude);

    if (_lastSentAt != null && _lastSentPoint != null) {
      final elapsed = now.difference(_lastSentAt!);
      final distanceMeters = Geolocator.distanceBetween(
        _lastSentPoint!.latitude,
        _lastSentPoint!.longitude,
        point.latitude,
        point.longitude,
      );
      if (elapsed < RealtimeLocationConfig.minUpdateInterval &&
          distanceMeters < RealtimeLocationConfig.minDistanceMeters) {
        return;
      }
    }

    _lastSentAt = now;
    _lastSentPoint = point;

    final payload = {
      'rideId': rideId,
      'lat': position.latitude,
      'lng': position.longitude,
      'accuracy': position.accuracy,
      'heading': position.heading,
      'speed': position.speed,
      'timestamp': now.toUtc().toIso8601String(),
    };

    final socket = _socket;
    if (socket != null && socket.isConnected) {
      final ack = await socket.emitWithAck('location:update', payload);
      if (ack['ok'] == true) return;
      if (ack['code'] == 'RIDE_COMPLETED' ||
          ack['code'] == 'RIDE_CANCELLED' ||
          ack['code'] == 'LOCATION_SHARING_DISABLED') {
        await stopTracking();
        return;
      }
    }

    // REST fallback when WebSocket is temporarily unavailable
    try {
      await _dioClient.client.post(
        ApiEndpoints.rideLocations(rideId),
        data: payload,
      );
    } catch (e) {
      dev.log('GPS REST fallback failed: $e');
    }
  }

  Future<void> _stopPositionStream() async {
    await _positionSub?.cancel();
    _positionSub = null;
  }

  Future<void> stopTracking() async {
    await _stopPositionStream();
    _staleCheckTimer?.cancel();
    _staleCheckTimer = null;
    if (_activeRideId != null) {
      await _socket?.leaveRide(_activeRideId!);
    }
    _activeRideId = null;
    _sharingEnabled = false;
    _lastSentAt = null;
    _lastSentPoint = null;
    peerLocation.value = null;
    peerUpdatedAt.value = null;
    isPeerLocationStale.value = false;
  }

  @override
  void onClose() {
    stopTracking();
    super.onClose();
  }
}
