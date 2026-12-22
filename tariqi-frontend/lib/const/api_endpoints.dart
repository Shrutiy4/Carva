import 'package:tariqi/const/app_config.dart';

class ApiEndpoints {
  static const String baseUrl = AppConfig.baseUrl;

  // Auth endpoints
  static const String login = '$baseUrl/auth/login';
  static const String signup = '$baseUrl/auth/signup';

  // Driver endpoints
  static const String driverProfile = '$baseUrl/driver/get/info';
  static const String driverStartRide = '$baseUrl/driver/create/ride';
  static const String driverEndRide = '$baseUrl/driver/end/ride';
  static const String driverEndClientRide = '$baseUrl/driver/end/client/ride';
  static const String driverRideStatus = '$baseUrl/driver/ride';
  static const String driverAcceptRequest = '$baseUrl/driver/accept-request';
  static const String driverDeclineRequest = '$baseUrl/driver/decline-request';

  // Join request & lifecycle endpoints
  static const String joinRequestsPending = '$baseUrl/joinRequests/pending';
  static const String joinRequestApprove = '$baseUrl/joinRequests';
  static const String joinRequestPickup = '$baseUrl/joinRequests';
  static const String joinRequestDropoff = '$baseUrl/joinRequests';

  static String joinRequestArriving(String requestId) =>
      '$baseUrl/joinRequests/$requestId/arriving';
  static String pickupPin(String requestId) =>
      '$baseUrl/joinRequests/$requestId/pickup-pin';
  static String regeneratePickupPin(String requestId) =>
      '$baseUrl/joinRequests/$requestId/pickup-pin/regenerate';
  static String verifyPickupPin(String requestId) =>
      '$baseUrl/joinRequests/$requestId/verify-pickup';
  static String locationSharing(String requestId) =>
      '$baseUrl/joinRequests/$requestId/location-sharing';

  // Ride & realtime endpoints
  static String rideLocations(String rideId) =>
      '$baseUrl/rides/$rideId/locations';
  static String rideCancel(String rideId) => '$baseUrl/rides/$rideId/cancel';
  static String rideArriving(String rideId) =>
      '$baseUrl/rides/$rideId/arriving';
  static String activeCall(String rideId) =>
      '$baseUrl/rides/$rideId/call/active';
  static const String rtcConfig = '$baseUrl/realtime/rtc-config';

  // Chat endpoints
  static String chatRoom(String rideId) => '$baseUrl/chat/$rideId';
  static String chatMessages(String rideId) => '$baseUrl/chat/$rideId/messages';
  static String chatMessagesAck(String rideId) =>
      '$baseUrl/chat/$rideId/messages/ack';

  // User endpoints
  static const String userGetPendingRequests =
      '$baseUrl/user/get/pending/requests';
  static const String userRespondToRequest = '$baseUrl/user/respond/to/request';
  static const String userSetLocation = '$baseUrl/user/set/location';
  static const String userGetRideData = '$baseUrl/user/get/ride/data';
}
