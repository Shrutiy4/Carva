class ChatMessage {
  final String id;
  final String senderId;
  final String senderName;
  final String senderType;
  final String message;
  final DateTime createdAt;
  final bool isDriver;
  final String? clientMessageId;
  final int? seq;
  final String status;

  ChatMessage({
    required this.id,
    required this.senderId,
    required this.senderName,
    required this.message,
    required this.createdAt,
    required this.isDriver,
    this.senderType = 'Client',
    this.clientMessageId,
    this.seq,
    this.status = 'sent',
  });

  bool isMine(String currentUserId) =>
      currentUserId.isNotEmpty && senderId == currentUserId;

  ChatMessage copyWith({
    String? id,
    String? status,
    int? seq,
  }) {
    return ChatMessage(
      id: id ?? this.id,
      senderId: senderId,
      senderName: senderName,
      senderType: senderType,
      message: message,
      createdAt: createdAt,
      isDriver: isDriver,
      clientMessageId: clientMessageId,
      seq: seq ?? this.seq,
      status: status ?? this.status,
    );
  }

  factory ChatMessage.fromJson(Map<String, dynamic> json) {
    String senderName = '';
    bool isDriver = false;
    final rawSenderType = (json['senderType'] ?? 'Client').toString();

    if (rawSenderType == 'Driver') {
      isDriver = true;
      senderName = json['senderName'] ?? 'Driver';
    } else {
      if (json['senderName'] != null &&
          json['senderName'].toString().trim().isNotEmpty) {
        senderName = json['senderName'];
      } else if (json['senderType'] != null &&
          json['senderType'].toString().trim().isNotEmpty) {
        senderName = json['senderType'];
      } else {
        senderName = 'Client';
      }
    }

    DateTime createdAt;
    try {
      createdAt = DateTime.parse(
        json['timestamp'] ??
            json['createdAt'] ??
            DateTime.now().toIso8601String(),
      );
    } catch (_) {
      createdAt = DateTime.now();
    }

    return ChatMessage(
      id: (json['_id'] ?? json['id'] ?? '').toString(),
      senderId: json['sender'] is Map
          ? (json['sender']['_id'] ?? json['sender']['id'] ?? '').toString()
          : (json['sender'] ?? '').toString(),
      senderName: senderName,
      senderType: rawSenderType,
      message: (json['content'] ?? json['message'] ?? '').toString(),
      createdAt: createdAt,
      isDriver: isDriver,
      clientMessageId: json['clientMessageId']?.toString(),
      seq: json['seq'] is int
          ? json['seq'] as int
          : int.tryParse(json['seq']?.toString() ?? ''),
      status: (json['status'] ?? 'sent').toString(),
    );
  }
}
