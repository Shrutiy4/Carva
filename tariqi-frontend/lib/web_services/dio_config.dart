import 'dart:developer' as dev;
import 'package:dio/dio.dart';
import 'package:get/get.dart' as getx;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:tariqi/const/api_data/api_links.dart';
import 'package:tariqi/const/routes/routes_names.dart';
import 'package:tariqi/controller/auth_controllers/login_controller.dart';

class DioClient {
  static final DioClient _instance = DioClient._internal();
  factory DioClient() => _instance;

  late Dio dio;

  static const Set<String> _sensitiveKeys = {
    'password',
    'token',
    'idtoken',
    'authorization',
    'pin',
    'pinhash',
    'pinsalt',
    'turncredential',
    'secret',
  };

  static dynamic redactSensitive(dynamic data) {
    if (data is Map) {
      return data.map((key, value) {
        final k = key.toString().toLowerCase();
        if (_sensitiveKeys.contains(k)) {
          return MapEntry(key, '***REDACTED***');
        }
        return MapEntry(key, redactSensitive(value));
      });
    }
    if (data is List) {
      return data.map(redactSensitive).toList();
    }
    return data;
  }

  DioClient._internal() {
    dio = Dio(
      BaseOptions(
        baseUrl: ApiLinks.serverBaseUrl,
        connectTimeout: const Duration(seconds: 30),
        receiveTimeout: const Duration(seconds: 30),
        validateStatus: (status) => status != null && status < 500,
      ),
    );

    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          final prefs = await SharedPreferences.getInstance();
          final token = (prefs.getString('authToken') ?? '').trim();
          if (token.isNotEmpty) {
            options.headers['Authorization'] = 'Bearer $token';
          } else {
            options.headers.remove('Authorization');
          }
          dev.log(
            'HTTP ${options.method} ${options.path} body=${redactSensitive(options.data)}',
          );
          return handler.next(options);
        },
        onResponse: (response, handler) async {
          dev.log(
            'HTTP ${response.statusCode} ${response.requestOptions.path}',
          );
          if (response.statusCode == 401 &&
              !response.requestOptions.path.contains('auth/')) {
            final prefs = await SharedPreferences.getInstance();
            await prefs.remove('authToken');
            if (LoginController.beginLoginNavigation(
              source: 'DioClient.401',
            )) {
              try {
                getx.Get.offAllNamed(AppRoutesNames.loginScreen);
              } finally {
                LoginController.completeLoginNavigation(source: 'DioClient.401');
              }
            }
          }
          return handler.next(response);
        },
        onError: (error, handler) {
          dev.log(
            'HTTP error ${error.requestOptions.method} ${error.requestOptions.path}: ${error.message}',
          );
          return handler.next(error);
        },
      ),
    );
  }

  Dio get client => dio;
}
