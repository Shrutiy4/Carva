import 'dart:async';
import 'dart:developer' as dev;

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:geolocator/geolocator.dart';
import 'package:get/get.dart';
import 'package:latlong2/latlong.dart';
import 'package:tariqi/client_repo/client_rides_repo.dart';
import 'package:tariqi/client_repo/get_routes_repo.dart';
import 'package:tariqi/const/class/request_state.dart';
import 'package:tariqi/const/class/screen_size.dart';
import 'package:tariqi/const/colors/app_colors.dart';
import 'package:tariqi/const/functions/location_display_helper.dart';
import 'package:tariqi/const/routes/routes_names.dart';
import 'package:tariqi/models/user_rides_model.dart';
import 'package:tariqi/services/realtime_location_service.dart';
import 'package:tariqi/services/socket_service.dart';
import 'package:tariqi/services/voice_call_service.dart';
import 'package:tariqi/web_services/dio_config.dart';

class TrackRideController extends GetxController {
  TrackRideController({
    GetRoutesRepo? getRoutesRepo,
    ClientRidesRepo? clientRidesRepo,
  }) : getRoutesRepo = getRoutesRepo ?? GetRoutesRepo(dioClient: DioClient()),
       clientRidesRepo =
           clientRidesRepo ?? ClientRidesRepo(dioClient: DioClient());

  final Rx<RequestState> requestState = RequestState.loading.obs;
  final RxList<LatLng> routes = RxList<LatLng>([]);
  final RxList<Marker> markers = RxList<Marker>([]);
  final RxDouble distance = 0.0.obs;
  final RxInt etaMinutes = 0.obs;
  final RxString liveStatusText = "Waiting for driver location".obs;
  final RxString ridePhase = "waiting_pickup".obs;
  final RxString lifecycleStatus = "ACCEPTED".obs;
  final RxString pickupLabel = "Pickup location".obs;
  final RxString dropoffLabel = "Destination".obs;
  final RxString driverName = "Driver details unavailable".obs;
  final RxString driverCarLabel = "Vehicle details unavailable".obs;
  final RxString liveSupportText = "Live trip details will appear here.".obs;

  // Pickup PIN & consent state
  final RxString pickupPin = ''.obs;
  final Rxn<DateTime> pickupPinExpiresAt = Rxn<DateTime>();
  final RxBool pickupPinVerified = false.obs;
  final RxBool locationSharingEnabled = false.obs;
  final RxBool isTogglingLocationSharing = false.obs;
  final RxBool isRegeneratingPin = false.obs;

  // Real-time location staleness & socket connectivity
  final RxBool isDriverLocationStale = false.obs;
  final Rxn<DateTime> driverLocationUpdatedAt = Rxn<DateTime>();
  final Rx<SocketConnectionState> socketState =
      SocketConnectionState.disconnected.obs;

  late MapController mapController;

  final GetRoutesRepo getRoutesRepo;
  final ClientRidesRepo clientRidesRepo;

  List<Routes> route = [];
  String rideId = "";
  String requestId = "";
  String driverId = "";

  Position userPosition = Position(
    longitude: 31.231865086027796,
    latitude: 30.042687574993323,
    timestamp: DateTime.now(),
    accuracy: 0.0,
    altitude: 0.0,
    altitudeAccuracy: 0.0,
    heading: 0.0,
    headingAccuracy: 0.0,
    speed: 0.0,
    speedAccuracy: 0.0,
  );

  Timer? _liveRideRefreshTimer;
  Timer? _stalenessTimer;
  StreamSubscription<Map<String, dynamic>>? _locationSub;
  StreamSubscription<Map<String, dynamic>>? _rideStatusSub;
  StreamSubscription<Map<String, dynamic>>? _rideCancelSub;
  StreamSubscription<Map<String, dynamic>>? _pinIssuedSub;
  StreamSubscription<Map<String, dynamic>>? _pinVerifiedSub;
  StreamSubscription<void>? _reconnectSub;
  Worker? _socketStateWorker;
  bool _hasHandledTerminalTransition = false;
  bool _hasFittedInitialCamera = false;

  LatLng? _driverLocation;
  LatLng? _lastRoutedDriverLocation;
  DateTime? _lastRoutedAt;
  LatLng? _pickupLocation;
  LatLng? _dropoffLocation;

  SocketService? get _socketService =>
      Get.isRegistered<SocketService>() ? Get.find<SocketService>() : null;

  RealtimeLocationService? get _locationService =>
      Get.isRegistered<RealtimeLocationService>()
          ? Get.find<RealtimeLocationService>()
          : null;

  VoiceCallService? get _callService =>
      Get.isRegistered<VoiceCallService>() ? Get.find<VoiceCallService>() : null;

  LatLng? _latLngFromDynamic(dynamic value) {
    if (value is LatLng) return value;
    if (value is Routes && value.lat != null && value.lng != null) {
      return LatLng(value.lat!, value.lng!);
    }
    if (value is Map) {
      final map = Map<String, dynamic>.from(value);
      final lat = map['lat'];
      final lng = map['lng'];
      if (lat is num && lng is num) {
        return LatLng(lat.toDouble(), lng.toDouble());
      }
    }
    return null;
  }

  Marker _buildTargetMarker(LatLng point, {required bool isDropoff}) {
    return Marker(
      point: point,
      width: 38,
      height: 38,
      child: Icon(
        isDropoff ? Icons.flag_rounded : Icons.location_on_rounded,
        color: isDropoff ? AppColors.success : AppColors.blueColor,
        size: 34,
      ),
    );
  }

  Marker _buildDriverMarker(LatLng point, {required bool stale}) {
    return Marker(
      point: point,
      width: 40,
      height: 40,
      child: Container(
        decoration: BoxDecoration(
          color: Colors.white,
          shape: BoxShape.circle,
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: 0.16),
              blurRadius: 6,
            ),
          ],
        ),
        child: Icon(
          Icons.directions_car_rounded,
          color: stale ? AppColors.warning : AppColors.primaryBlue,
          size: 26,
        ),
      ),
    );
  }

  void _clearLiveRideUiState() {
    routes.clear();
    markers.clear();
    distance.value = 0.0;
    etaMinutes.value = 0;
    liveStatusText.value = "Trip completed";
    ridePhase.value = "finished";
    lifecycleStatus.value = "COMPLETED";
    pickupLabel.value = "Pickup location";
    dropoffLabel.value = "Destination";
    driverName.value = "Driver details unavailable";
    driverCarLabel.value = "Vehicle details unavailable";
    liveSupportText.value = "Live trip details will appear here.";
    pickupPin.value = '';
    requestState.value = RequestState.none;
    update();
  }

  String _formatDriverName(Map<String, dynamic>? driver) {
    if (driver == null) return "Driver details unavailable";
    final firstName = (driver['firstName'] ?? '').toString().trim();
    final lastName = (driver['lastName'] ?? '').toString().trim();
    final fullName = '$firstName $lastName'.trim();
    return fullName.isEmpty ? "Driver details unavailable" : fullName;
  }

  String _formatDriverCar(Map<String, dynamic>? driver) {
    if (driver == null) return "Vehicle details unavailable";
    final carDetails = driver['carDetails'] is Map
        ? Map<String, dynamic>.from(driver['carDetails'])
        : null;
    final make = (carDetails?['make'] ?? '').toString().trim();
    final model = (carDetails?['model'] ?? '').toString().trim();
    final plate = (carDetails?['licensePlate'] ?? '').toString().trim();

    final title = '$make $model'.trim();
    if (title.isEmpty && plate.isEmpty) {
      return "Vehicle details unavailable";
    }
    if (plate.isEmpty) return title;
    if (title.isEmpty) return plate;
    return '$title • $plate';
  }

  String _phaseStatusText(String phase) {
    switch (phase) {
      case 'driver_arriving':
        return 'Driver is heading to your pickup';
      case 'onboard':
        return 'You are onboard';
      case 'finished':
        return 'Trip completed';
      case 'waiting_pickup':
      default:
        return 'Waiting for pickup';
    }
  }

  String phaseSupportText(String phase) {
    switch (phase) {
      case 'driver_arriving':
        return 'Share your pickup PIN with the driver when they arrive.';
      case 'onboard':
        return 'Pickup verified. Your trip is now in progress.';
      case 'finished':
        return 'This trip has ended and will remain in your history.';
      case 'waiting_pickup':
      default:
        return 'We are syncing driver location, ETA, and route details.';
    }
  }

  String phaseChipLabel(String phase) {
    switch (lifecycleStatus.value) {
      case 'ARRIVING':
        return 'DRIVER ARRIVING';
      case 'IN_PROGRESS':
        return 'IN PROGRESS';
      case 'COMPLETED':
        return 'COMPLETED';
      case 'CANCELLED':
        return 'CANCELLED';
      case 'ACCEPTED':
      default:
        switch (phase) {
          case 'driver_arriving':
            return 'DRIVER ARRIVING';
          case 'onboard':
            return 'ONBOARD';
          case 'finished':
            return 'FINISHED';
          default:
            return 'WAITING PICKUP';
        }
    }
  }

  String get distanceDisplay {
    if (distance.value <= 0) {
      return "Live route updating";
    }
    return '${(distance.value / 1000).toStringAsFixed(2)} km away';
  }

  String get etaDisplay {
    if (etaMinutes.value <= 0) {
      return "Estimating";
    }
    return '${etaMinutes.value} min';
  }

  String get locationFreshnessLabel {
    if (driverLocationUpdatedAt.value == null) {
      return 'Awaiting live GPS';
    }
    if (isDriverLocationStale.value) {
      final ageSec =
          DateTime.now().difference(driverLocationUpdatedAt.value!).inSeconds;
      return 'Last updated ${ageSec}s ago (stale)';
    }
    return 'Live GPS active';
  }

  Future<bool> _clientStillHasActiveTrip() async {
    final ridesResponse = await clientRidesRepo.getRides();
    if (!ridesResponse.isRight) return true;

    final rides = ridesResponse.right['rides'];
    if (rides is! List) return true;

    return rides.any((ride) {
      if (ride is! Map) return false;
      final rideMap = Map<String, dynamic>.from(ride);
      final rideStatus = (rideMap['status'] ?? '').toString().toLowerCase();
      return rideMap['rideId'] == rideId &&
          (rideStatus == 'accepted' ||
              rideStatus == 'active' ||
              rideStatus == 'pending');
    });
  }

  Future<void> _handleTerminalTripTransition(String reason) async {
    if (_hasHandledTerminalTransition || isClosed) return;
    _hasHandledTerminalTransition = true;

    dev.log("TRACK_RIDE: terminal transition reason=$reason rideId=$rideId");
    _liveRideRefreshTimer?.cancel();
    _stalenessTimer?.cancel();
    await _locationService?.stopTracking();
    _clearLiveRideUiState();

    if (Get.currentRoute != AppRoutesNames.userTripsScreen) {
      Get.offNamed(AppRoutesNames.userTripsScreen);
    }
  }

  void _fitMarkers(List<LatLng> points) {
    if (points.isEmpty || _hasFittedInitialCamera) return;
    _hasFittedInitialCamera = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      try {
        mapController.fitCamera(
          CameraFit.coordinates(
            maxZoom: 15,
            padding: EdgeInsets.all((ScreenSize.screenWidth ?? 360) * 0.1),
            coordinates: points,
          ),
        );
      } catch (_) {}
    });
  }

  void _updateMapMarkersAndMetrics({bool refreshRoute = false}) {
    final bool pickedUp =
        pickupPinVerified.value || ridePhase.value == 'onboard';
    final LatLng? targetLocation =
        pickedUp ? (_dropoffLocation ?? _pickupLocation) : _pickupLocation;

    final updatedMarkers = <Marker>[];
    if (targetLocation != null) {
      updatedMarkers.add(
        _buildTargetMarker(targetLocation, isDropoff: pickedUp),
      );
    }
    if (_driverLocation != null) {
      updatedMarkers.add(
        _buildDriverMarker(
          _driverLocation!,
          stale: isDriverLocationStale.value,
        ),
      );
    }
    markers.assignAll(updatedMarkers);

    if (_driverLocation != null && targetLocation != null) {
      _fitMarkers([_driverLocation!, targetLocation]);
      final distanceMeters = Geolocator.distanceBetween(
        _driverLocation!.latitude,
        _driverLocation!.longitude,
        targetLocation.latitude,
        targetLocation.longitude,
      );
      distance.value = distanceMeters;
      final distanceKm = distanceMeters / 1000;
      etaMinutes.value = ((distanceKm / 30.0) * 60).ceil().clamp(1, 180);
      liveStatusText.value = _phaseStatusText(ridePhase.value);

      if (refreshRoute && _shouldRefreshRoute(_driverLocation!, targetLocation)) {
        _lastRoutedDriverLocation = _driverLocation;
        _lastRoutedAt = DateTime.now();
        getRoutes(
          pickLat: _driverLocation!.latitude,
          pickLong: _driverLocation!.longitude,
          dropLat: targetLocation.latitude,
          dropLong: targetLocation.longitude,
        );
      }
    }
  }

  bool _shouldRefreshRoute(LatLng driverLoc, LatLng targetLoc) {
    if (_lastRoutedDriverLocation == null || _lastRoutedAt == null) {
      return true;
    }
    final movedMeters = Geolocator.distanceBetween(
      _lastRoutedDriverLocation!.latitude,
      _lastRoutedDriverLocation!.longitude,
      driverLoc.latitude,
      driverLoc.longitude,
    );
    final elapsed = DateTime.now().difference(_lastRoutedAt!);
    return movedMeters >= 150.0 || elapsed >= const Duration(seconds: 25);
  }

  void initialMapService() {
    if (route.isEmpty || !route.every((e) => e.lat != null && e.lng != null)) {
      requestState.value = RequestState.none;
      return;
    }

    final points = route.map((e) => LatLng(e.lat!, e.lng!)).toList();
    markers.assignAll([
      _buildTargetMarker(points.first, isDropoff: false),
      _buildDriverMarker(points.last, stale: false),
    ]);
    _fitMarkers(points);

    getRoutes(
      pickLat: points.first.latitude,
      pickLong: points.first.longitude,
      dropLat: points.last.latitude,
      dropLong: points.last.longitude,
    );

    requestState.value = RequestState.success;
  }

  Future<void> getRoutes({
    required double pickLat,
    required double pickLong,
    required double dropLat,
    required double dropLong,
  }) async {
    try {
      final response = await getRoutesRepo.getRoutes(
        lat1: pickLat,
        long1: pickLong,
        lat2: dropLat,
        long2: dropLong,
      );

      if (response.isNotEmpty) {
        routes.assignAll(response.map((e) => LatLng(e[1], e[0])).toList());
      }
    } catch (e) {
      dev.log("TRACK_RIDE: route fetch failed $e");
    }
    update();
  }

  void _bindRealtimeStreams() {
    final socket = _socketService;
    if (socket == null) return;

    socketState.value = socket.connectionState.value;
    _socketStateWorker?.dispose();
    _socketStateWorker = ever<SocketConnectionState>(
      socket.connectionState,
      (val) => socketState.value = val,
    );

    _locationSub?.cancel();
    _locationSub = socket.locationUpdates.listen((event) {
      if (event['rideId']?.toString() != rideId) return;
      if (event['role']?.toString() != 'driver') return;

      final loc = event['location'] is Map
          ? Map<String, dynamic>.from(event['location'] as Map)
          : null;
      final lat = (loc?['lat'] as num?)?.toDouble();
      final lng = (loc?['lng'] as num?)?.toDouble();
      if (lat == null || lng == null) return;

      _driverLocation = LatLng(lat, lng);
      final parsedTime = DateTime.tryParse(event['timestamp']?.toString() ?? '');
      driverLocationUpdatedAt.value = parsedTime ?? DateTime.now();
      isDriverLocationStale.value = false;
      _updateMapMarkersAndMetrics(refreshRoute: true);
    });

    _rideStatusSub?.cancel();
    _rideStatusSub = socket.rideStatusUpdates.listen((event) {
      if (event['rideId']?.toString() != rideId) return;
      final nextBookingLifecycle =
          event['bookingLifecycleStatus']?.toString() ?? '';
      final rideStatus = event['rideStatus']?.toString() ?? '';

      if (nextBookingLifecycle.isNotEmpty) {
        lifecycleStatus.value = nextBookingLifecycle;
        if (nextBookingLifecycle == 'IN_PROGRESS') {
          pickupPinVerified.value = true;
          pickupPin.value = '';
          ridePhase.value = 'onboard';
        } else if (nextBookingLifecycle == 'ARRIVING') {
          ridePhase.value = 'driver_arriving';
        }
      }

      if (rideStatus == 'completed' ||
          rideStatus == 'cancelled' ||
          nextBookingLifecycle == 'COMPLETED' ||
          nextBookingLifecycle == 'CANCELLED') {
        _handleTerminalTripTransition('socketRideTerminal');
        return;
      }

      refreshLiveRideData();
    });

    _rideCancelSub?.cancel();
    _rideCancelSub = socket.rideCancellations.listen((event) {
      if (event['rideId']?.toString() == rideId) {
        _handleTerminalTripTransition('socketRideCancelled');
      }
    });

    _pinIssuedSub?.cancel();
    _pinIssuedSub = socket.pickupPinsIssued.listen((event) {
      if (event['rideId']?.toString() != rideId) return;
      final pin = event['pin']?.toString() ?? '';
      if (pin.isNotEmpty) {
        pickupPin.value = pin;
        pickupPinExpiresAt.value =
            DateTime.tryParse(event['expiresAt']?.toString() ?? '');
      }
    });

    _pinVerifiedSub?.cancel();
    _pinVerifiedSub = socket.pickupPinsVerified.listen((event) {
      if (event['rideId']?.toString() != rideId) return;
      pickupPinVerified.value = true;
      pickupPin.value = '';
      lifecycleStatus.value = 'IN_PROGRESS';
      ridePhase.value = 'onboard';
      liveStatusText.value = _phaseStatusText('onboard');
      liveSupportText.value = phaseSupportText('onboard');
      _updateMapMarkersAndMetrics(refreshRoute: true);
    });

    _reconnectSub?.cancel();
    _reconnectSub = socket.onReconnected.listen((_) async {
      await refreshLiveRideData();
      await _fetchPickupPinIfNeeded();
      final snapshot = await clientRidesRepo.getRideLocationsSnapshot(
        rideId: rideId,
      );
      _applyLocationsSnapshot(snapshot);
    });

    _stalenessTimer?.cancel();
    _stalenessTimer = Timer.periodic(const Duration(seconds: 5), (_) {
      final updated = driverLocationUpdatedAt.value;
      if (updated == null) return;
      final stale = DateTime.now().difference(updated) >
          RealtimeLocationConfig.staleThreshold;
      if (stale != isDriverLocationStale.value) {
        isDriverLocationStale.value = stale;
        _updateMapMarkersAndMetrics();
      }
    });
  }

  void _applyLocationsSnapshot(Map<String, dynamic>? snapshot) {
    if (snapshot == null || snapshot['locations'] is! List) return;
    final list = snapshot['locations'] as List;
    for (final entry in list) {
      if (entry is! Map) continue;
      if (entry['role'] == 'driver') {
        final loc = _latLngFromDynamic(entry['currentLocation']);
        if (loc != null) {
          _driverLocation = loc;
          final updated =
              DateTime.tryParse(entry['updatedAt']?.toString() ?? '');
          driverLocationUpdatedAt.value = updated;
          isDriverLocationStale.value = entry['isStale'] == true;
          _updateMapMarkersAndMetrics(refreshRoute: true);
        }
      }
    }
  }

  Future<void> _fetchPickupPinIfNeeded() async {
    if (requestId.isEmpty || pickupPinVerified.value) return;
    final res = await clientRidesRepo.getPickupPin(requestId: requestId);
    if (res == null) return;

    if (res['verified'] == true) {
      pickupPinVerified.value = true;
      pickupPin.value = '';
      return;
    }

    final pin = res['pin']?.toString() ?? '';
    if (pin.isNotEmpty) {
      pickupPin.value = pin;
      pickupPinExpiresAt.value =
          DateTime.tryParse(res['expiresAt']?.toString() ?? '');
    }
  }

  Future<void> regeneratePickupPin() async {
    if (requestId.isEmpty || isRegeneratingPin.value) return;
    isRegeneratingPin.value = true;
    try {
      final res =
          await clientRidesRepo.regeneratePickupPin(requestId: requestId);
      if (res != null && res['pin'] != null) {
        pickupPin.value = res['pin'].toString();
        pickupPinExpiresAt.value =
            DateTime.tryParse(res['expiresAt']?.toString() ?? '');
      }
    } finally {
      isRegeneratingPin.value = false;
    }
  }

  Future<void> toggleLocationSharing(bool enabled) async {
    if (requestId.isEmpty || isTogglingLocationSharing.value) return;
    isTogglingLocationSharing.value = true;
    try {
      final ok = await clientRidesRepo.setLocationSharing(
        requestId: requestId,
        enabled: enabled,
      );
      if (ok) {
        locationSharingEnabled.value = enabled;
        await _locationService?.setPassengerSharingEnabled(
          rideId: rideId,
          enabled: enabled,
        );
      }
    } finally {
      isTogglingLocationSharing.value = false;
    }
  }

  Future<void> callDriver() async {
    if (rideId.isEmpty) return;
    final callService = _callService;
    if (callService == null) return;
    await callService.initiateCall(
      rideId: rideId,
      targetUserId: driverId.isNotEmpty ? driverId : null,
      fallbackPeerName: driverName.value,
    );
  }

  Future<void> refreshLiveRideData({bool showLoading = false}) async {
    if (rideId.isEmpty) {
      requestState.value = RequestState.none;
      return;
    }

    if (showLoading) {
      requestState.value = RequestState.loading;
    }

    final response = await clientRidesRepo.getRideLiveData(rideId: rideId);
    if (response.isLeft) {
      final stillActive = await _clientStillHasActiveTrip();
      if (!stillActive) {
        await _handleTerminalTripTransition('liveEndpointNoLongerAuthorized');
        return;
      }
      liveStatusText.value = "Live ride details are updating";
      liveSupportText.value = phaseSupportText(ridePhase.value);
      requestState.value = RequestState.success;
      return;
    }

    final data = response.right;
    final locations = data['locations'] is List
        ? List<Map<String, dynamic>>.from(
            (data['locations'] as List).whereType<Map>(),
          )
        : <Map<String, dynamic>>[];
    final driverLocationEntry =
        locations.cast<Map<String, dynamic>?>().firstWhere(
              (entry) => entry?['role'] == 'driver',
              orElse: () => null,
            );

    final selfPassenger = data['selfPassenger'] is Map<String, dynamic>
        ? Map<String, dynamic>.from(data['selfPassenger'])
        : data['selfPassenger'] is Map
            ? Map<String, dynamic>.from(data['selfPassenger'] as Map)
            : null;

    if (selfPassenger == null || selfPassenger['droppedOff'] == true) {
      await _handleTerminalTripTransition('selfPassengerMissingOrDroppedOff');
      return;
    }

    if (selfPassenger['requestId'] != null) {
      requestId = selfPassenger['requestId'].toString();
    }
    if (selfPassenger['lifecycleStatus'] != null) {
      lifecycleStatus.value = selfPassenger['lifecycleStatus'].toString();
      if (lifecycleStatus.value == 'IN_PROGRESS') {
        pickupPinVerified.value = true;
      }
    }
    final previousSharing = locationSharingEnabled.value;
    locationSharingEnabled.value =
        selfPassenger['locationSharingEnabled'] == true;
    if (locationSharingEnabled.value != previousSharing) {
      await _locationService?.setPassengerSharingEnabled(
        rideId: rideId,
        enabled: locationSharingEnabled.value,
      );
    }

    final driverData = data['driver'] is Map<String, dynamic>
        ? Map<String, dynamic>.from(data['driver'])
        : data['driver'] is Map
            ? Map<String, dynamic>.from(data['driver'] as Map)
            : null;
    if (driverData != null && driverData['_id'] != null) {
      driverId = driverData['_id'].toString();
    }
    driverName.value = _formatDriverName(driverData);
    driverCarLabel.value = _formatDriverCar(driverData);

    final backendRidePhase = (data['ridePhase'] ?? '').toString().trim();
    ridePhase.value =
        backendRidePhase.isEmpty ? 'waiting_pickup' : backendRidePhase;
    liveSupportText.value = phaseSupportText(ridePhase.value);

    final restDriverLoc =
        _latLngFromDynamic(driverLocationEntry?['currentLocation']);
    if (restDriverLoc != null && _driverLocation == null) {
      _driverLocation = restDriverLoc;
    }
    _pickupLocation = _latLngFromDynamic(
      selfPassenger['pickupLocation'] ?? selfPassenger['pickup'],
    );
    _dropoffLocation = _latLngFromDynamic(
      selfPassenger['dropoffLocation'] ?? selfPassenger['dropoff'],
    );
    pickupLabel.value = await LocationDisplayHelper.resolveLabel(
      selfPassenger['pickupLocation'] ?? selfPassenger['pickup'],
      fallback: 'Pickup location',
    );
    dropoffLabel.value = await LocationDisplayHelper.resolveLabel(
      selfPassenger['dropoffLocation'] ?? selfPassenger['dropoff'],
      fallback: 'Destination',
    );

    _updateMapMarkersAndMetrics(refreshRoute: true);
    await _fetchPickupPinIfNeeded();
    requestState.value = RequestState.success;
  }

  Future<void> initialServices() async {
    markers.clear();
    if (Get.arguments != null &&
        Get.arguments['userRidesModel'] is UserRidesModel) {
      final userRide = Get.arguments['userRidesModel'] as UserRidesModel;
      route = userRide.route ?? [];
      rideId = userRide.rideId ?? "";
      requestId = userRide.requestId ?? "";
    } else {
      route = [];
      rideId = "";
    }

    initialMapService();
    _bindRealtimeStreams();
    if (rideId.isNotEmpty) {
      _socketService?.connect();
      await _socketService?.joinRide(rideId);
      await _locationService?.startTrackingRide(
        rideId: rideId,
        isDriver: false,
        sharingEnabled: locationSharingEnabled.value,
      );
      final snapshot = await clientRidesRepo.getRideLocationsSnapshot(
        rideId: rideId,
      );
      _applyLocationsSnapshot(snapshot);
    }

    await refreshLiveRideData(showLoading: true);
    _liveRideRefreshTimer?.cancel();
    // Fallback periodic refresh only when socket is not connected
    _liveRideRefreshTimer = Timer.periodic(const Duration(seconds: 15), (_) {
      if (!(_socketService?.isConnected ?? false)) {
        refreshLiveRideData();
      }
    });
  }

  @override
  void onInit() {
    mapController = MapController();
    super.onInit();
  }

  @override
  void onReady() {
    initialServices();
    super.onReady();
  }

  @override
  void onClose() {
    _liveRideRefreshTimer?.cancel();
    _stalenessTimer?.cancel();
    _locationSub?.cancel();
    _rideStatusSub?.cancel();
    _rideCancelSub?.cancel();
    _pinIssuedSub?.cancel();
    _pinVerifiedSub?.cancel();
    _reconnectSub?.cancel();
    _socketStateWorker?.dispose();
    _locationService?.stopTracking();
    super.onClose();
  }
}
