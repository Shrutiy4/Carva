import 'dart:convert';
import 'dart:developer';
import 'package:get/get.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:tariqi/services/socket_service.dart';

class AuthController extends GetxController {
  RxString token = ''.obs;
  RxBool isLoggedIn = false.obs;
  RxString userId = ''.obs;
  RxString userRole = ''.obs;

  Map<String, dynamic>? _decodeJwtPayload(String jwt) {
    try {
      final parts = jwt.split('.');
      if (parts.length != 3) return null;
      final normalized = base64Url.normalize(parts[1]);
      final decoded = utf8.decode(base64Url.decode(normalized));
      final payload = jsonDecode(decoded);
      if (payload is Map<String, dynamic>) {
        return payload;
      }
    } catch (_) {}
    return null;
  }

  void _syncClaims(String jwt) {
    if (jwt.isEmpty) {
      userId.value = '';
      userRole.value = '';
      return;
    }
    final claims = _decodeJwtPayload(jwt);
    userId.value = claims?['id']?.toString() ?? '';
    userRole.value = claims?['role']?.toString() ?? '';
  }

  bool isTokenExpired([String? candidateToken]) {
    final target = (candidateToken ?? token.value).trim();
    if (target.isEmpty) return true;
    final claims = _decodeJwtPayload(target);
    if (claims == null) return false;
    final exp = claims['exp'];
    if (exp is num) {
      final expiryMs = exp.toInt() * 1000;
      return DateTime.now().millisecondsSinceEpoch >= expiryMs;
    }
    return false;
  }

  Future<void> saveToken(String newToken) async {
    final trimmed = newToken.trim();
    log("Saving auth token (redacted)");
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('authToken', trimmed);
    token.value = trimmed;
    _syncClaims(trimmed);
    isLoggedIn.value = trimmed.isNotEmpty && !isTokenExpired(trimmed);
    if (isLoggedIn.value && Get.isRegistered<SocketService>()) {
      Get.find<SocketService>().connect(forceReconnect: true);
    }
  }

  Future<void> loadToken() async {
    final prefs = await SharedPreferences.getInstance();
    final storedToken = (prefs.getString('authToken') ?? '').trim();

    if (storedToken.isEmpty || isTokenExpired(storedToken)) {
      if (storedToken.isNotEmpty) {
        log("Stored token is expired; clearing session");
        await prefs.remove('authToken');
      }
      token.value = '';
      userId.value = '';
      userRole.value = '';
      isLoggedIn.value = false;
      return;
    }

    token.value = storedToken;
    _syncClaims(storedToken);
    isLoggedIn.value = true;
    if (Get.isRegistered<SocketService>()) {
      Get.find<SocketService>().connect();
    }
  }

  Future<void> clearToken() async {
    log("Clearing auth token");
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove('authToken');
    token.value = '';
    userId.value = '';
    userRole.value = '';
    isLoggedIn.value = false;
    if (Get.isRegistered<SocketService>()) {
      Get.find<SocketService>().disconnect();
    }
  }

  bool isValidToken() {
    return token.value.isNotEmpty && !isTokenExpired(token.value);
  }

  @override
  void onInit() {
    loadToken();
    super.onInit();
  }
}
