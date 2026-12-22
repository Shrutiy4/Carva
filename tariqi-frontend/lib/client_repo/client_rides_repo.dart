import 'package:either_dart/either.dart';
import 'package:tariqi/const/api_endpoints.dart';
import 'package:tariqi/const/api_data/api_links.dart';
import 'package:tariqi/const/class/request_state.dart';
import 'package:tariqi/web_services/dio_config.dart';

class ClientRidesRepo {
  final DioClient dioClient;

  ClientRidesRepo({required this.dioClient});

  Future<Either<RequestState, Map<String, dynamic>>> getRides() async {
    try {
      var response = await dioClient.client.get(ApiLinks.allClientRides);

      if (response.statusCode == 200 || response.statusCode == 201) {
        return Right(response.data);
      } else {
        return Left(RequestState.failed);
      }
    } catch (e) {
      return Left(RequestState.error);
    }
  }

  Future<Either<RequestState, Map<String, dynamic>>> getRideLiveData({
    required String rideId,
  }) async {
    try {
      final response = await dioClient.client.get(
        "${ApiEndpoints.userGetRideData}/$rideId",
      );

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        return Right(Map<String, dynamic>.from(response.data));
      }
      return Left(RequestState.failed);
    } catch (e) {
      return Left(RequestState.error);
    }
  }

  Future<bool> updateCurrentLocation({
    required double lat,
    required double lng,
  }) async {
    try {
      final response = await dioClient.client.post(
        ApiEndpoints.userSetLocation,
        data: {
          "currentLocation": {"lat": lat, "lng": lng},
        },
      );
      return response.statusCode == 200;
    } catch (_) {
      return false;
    }
  }

  Future<Map<String, dynamic>?> getPickupPin({
    required String requestId,
  }) async {
    try {
      final response = await dioClient.client.get(
        ApiEndpoints.pickupPin(requestId),
      );
      if (response.statusCode == 200 && response.data is Map) {
        return Map<String, dynamic>.from(response.data as Map);
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  Future<Map<String, dynamic>?> regeneratePickupPin({
    required String requestId,
  }) async {
    try {
      final response = await dioClient.client.post(
        ApiEndpoints.regeneratePickupPin(requestId),
      );
      if (response.statusCode == 200 && response.data is Map) {
        return Map<String, dynamic>.from(response.data as Map);
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  Future<bool> setLocationSharing({
    required String requestId,
    required bool enabled,
  }) async {
    try {
      final response = await dioClient.client.put(
        ApiEndpoints.locationSharing(requestId),
        data: {'enabled': enabled},
      );
      return response.statusCode == 200;
    } catch (_) {
      return false;
    }
  }

  Future<Map<String, dynamic>?> getRideLocationsSnapshot({
    required String rideId,
  }) async {
    try {
      final response = await dioClient.client.get(
        ApiEndpoints.rideLocations(rideId),
      );
      if (response.statusCode == 200 && response.data is Map) {
        return Map<String, dynamic>.from(response.data as Map);
      }
      return null;
    } catch (_) {
      return null;
    }
  }
}
