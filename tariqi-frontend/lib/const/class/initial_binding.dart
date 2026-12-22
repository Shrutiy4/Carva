import 'package:get/get_core/src/get_main.dart';
import 'package:get/get_instance/get_instance.dart';
import 'package:tariqi/web_services/dio_config.dart';
import 'package:tariqi/web_services/dio_payment_config.dart';
import 'package:tariqi/controller/auth_controllers/auth_controller.dart';
import 'package:tariqi/services/driver_service.dart';
import 'package:tariqi/services/socket_service.dart';
import 'package:tariqi/services/realtime_location_service.dart';
import 'package:tariqi/services/voice_call_service.dart';

class InitialBinding extends Bindings {
  @override
  void dependencies() {
    Get.put(DioClient());
    Get.put(DioPaymentClient());
    Get.put(SocketService(), permanent: true);
    Get.put(RealtimeLocationService(), permanent: true);
    Get.put(AuthController(), permanent: true);
    Get.put(DriverService(), permanent: true);
    Get.put(VoiceCallService(), permanent: true);
  }
}
