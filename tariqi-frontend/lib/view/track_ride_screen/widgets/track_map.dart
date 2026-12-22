import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:get/get.dart';
import 'package:latlong2/latlong.dart';
import 'package:tariqi/const/class/screen_size.dart';
import 'package:tariqi/const/colors/app_colors.dart';
import 'package:tariqi/const/map_config.dart';
import 'package:tariqi/controller/track_ride_controller/track_ride_controller.dart';

Widget trackMapView({required TrackRideController controller}) => SizedBox(
      height: (ScreenSize.screenHeight ?? 700) * 0.87,
      child: FlutterMap(
        mapController: controller.mapController,
        options: MapOptions(
          initialCenter: LatLng(
            controller.userPosition.latitude,
            controller.userPosition.longitude,
          ),
          initialZoom: 13.0,
        ),
        children: [
          TileLayer(
            urlTemplate: MapConfig.tileUrl,
            subdomains: MapConfig.subdomains,
            userAgentPackageName: MapConfig.packageName,
          ),
          Obx(
            () => PolylineLayer(
              polylines: controller.routes.isNotEmpty
                  ? [
                      Polyline(
                        points: controller.routes.toList(),
                        strokeWidth: 4.5,
                        color: AppColors.primaryBlue,
                      ),
                    ]
                  : const [],
            ),
          ),
          Obx(
            () => MarkerLayer(
              markers: controller.markers.toList(),
            ),
          ),
          RichAttributionWidget(
            alignment: Alignment.bottomLeft,
            attributions: [
              TextSourceAttribution('OpenStreetMap contributors'),
            ],
          ),
        ],
      ),
    );
