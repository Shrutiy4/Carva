const express = require("express");
const router = express.Router();
const JoinRequest = require("../models/joinRequest");
const Ride = require("../models/ride");
const Client = require("../models/client");
const { protect } = require("../middleware/auth");
const Notification = require("../models/Notification");
const { haversineDistance, calculatePrice } = require("../utils/geo");
const {
  BOOKING_STATES,
  RIDE_STATES,
  resolveBookingLifecycleState,
  markDriverArriving,
  syncRideStateFromAction,
  broadcastRideStatus,
} = require("../services/rideLifecycleService");
const {
  issuePickupPin,
  getPassengerPickupPin,
  verifyPickupPin,
  regeneratePickupPinForBooking,
} = require("../services/pickupVerificationService");
const { emitToRide, emitToUser } = require("../services/realtimeEmitter");

const handleServiceError = (res, error) => {
  const statusCode = error.statusCode || 500;
  const body = {
    message: error.message || "Server error",
  };
  if (error.code) body.code = error.code;
  if (typeof error.remainingAttempts === "number") {
    body.remainingAttempts = error.remainingAttempts;
  }
  if (typeof error.retryAfterMs === "number") {
    body.retryAfterMs = error.retryAfterMs;
  }
  return res.status(statusCode).json(body);
};

// Calculate price for a route before creating a join request
router.post("/calculate-price", protect, async (req, res) => {
  try {
    const { pickup, dropoff } = req.body;
    if (!pickup || !dropoff) {
      return res
        .status(400)
        .json({ message: "Pickup and dropoff coordinates required" });
    }
    const distance = haversineDistance(pickup, dropoff);
    const price = calculatePrice(distance);
    res.json({ price, distance });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Create a new join request with calculated price
router.post("/", protect, async (req, res) => {
  try {
    const { rideId, pickup, dropoff } = req.body;
    const clientId = req.user.id;

    // Check if client is already in a ride
    const client = await Client.findById(clientId);
    if (client && client.inRide) {
      return res.status(400).json({ message: "You are already in a ride" });
    }

    // Block concurrent ride-requesting while the client already has another
    // in-flight ride membership/request state anywhere in the system.
    const existingRequest = await JoinRequest.findOne({
      client: clientId,
      status: { $in: ["pending", "accepted"] },
    });

    if (existingRequest) {
      return res.status(400).json({
        message:
          "You already have an active or pending ride request. Finish or cancel it before requesting another ride.",
      });
    }

    const ride = await Ride.findById(rideId);
    if (!ride) {
      return res.status(404).json({ message: "Ride not found" });
    }

    if (ride.status !== "active") {
      return res.status(400).json({ message: "This ride is no longer active" });
    }

    // Check if client is already a passenger
    if (
      ride.passengers.some(
        (passengerId) => String(passengerId) === String(clientId),
      )
    ) {
      return res
        .status(400)
        .json({ message: "You are already a passenger in this ride" });
    }

    if (ride.availableSeats <= 0) {
      return res
        .status(400)
        .json({ message: "No available seats on this ride" });
    }

    const distance = haversineDistance(pickup, dropoff);
    const price = calculatePrice(distance);
    const request = new JoinRequest({
      ride: rideId,
      client: clientId,
      status: "pending",
      lifecycleStatus: BOOKING_STATES.REQUESTED,
      requestedAt: new Date(),
      pickup,
      dropoff,
      price,
      distance,
      approvals: [
        {
          user: ride.driver,
          role: "driver",
          approved: null,
        },
        ...ride.passengers.map((passengerId) => ({
          user: passengerId,
          role: "client",
          approved: null,
        })),
      ],
    });
    const savedJoinRequest = await request.save();

    // Notify driver
    const notificationToDriver = new Notification({
      recipient: ride.driver,
      type: "request_sent",
      message: "A new ride request has been sent to you.",
      ride: rideId,
    });
    await notificationToDriver.save();

    // Notify passengers
    for (const passengerId of ride.passengers) {
      const notificationToPassenger = new Notification({
        recipient: passengerId,
        type: "passenger_approval_request",
        message: "A new ride request has been sent for your ride.",
        ride: rideId,
      });
      await notificationToPassenger.save();
    }

    // Notify client
    const notificationToClient = new Notification({
      recipient: clientId,
      type: "request_sent",
      message: "Your join request has been sent.",
      ride: rideId,
    });
    await notificationToClient.save();

    emitToUser(ride.driver, "join_request:new", {
      requestId: String(savedJoinRequest._id),
      rideId: String(rideId),
      clientId: String(clientId),
      lifecycleStatus: BOOKING_STATES.REQUESTED,
      price,
      distance,
      pickup,
      dropoff,
      timestamp: new Date().toISOString(),
    });

    res.status(201).json(savedJoinRequest);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Driver marks arrival at passenger pickup (ACCEPTED -> ARRIVING)
router.put("/:requestId/arriving", protect, async (req, res) => {
  try {
    const result = await markDriverArriving({
      requestId: req.params.requestId,
      driverId: req.user.id,
      driverRole: req.user.role,
    });
    res.status(200).json(result.joinRequest);
  } catch (error) {
    handleServiceError(res, error);
  }
});

// Passenger retrieves their ride-scoped pickup PIN
router.get("/:requestId/pickup-pin", protect, async (req, res) => {
  try {
    const result = await getPassengerPickupPin({
      requestId: req.params.requestId,
      userId: req.user.id,
      userRole: req.user.role,
    });
    res.status(200).json(result);
  } catch (error) {
    handleServiceError(res, error);
  }
});

// Passenger regenerates pickup PIN if expired or needed
router.post("/:requestId/pickup-pin/regenerate", protect, async (req, res) => {
  try {
    const result = await regeneratePickupPinForBooking({
      requestId: req.params.requestId,
      userId: req.user.id,
      userRole: req.user.role,
    });
    res.status(200).json({
      requestId: req.params.requestId,
      pin: result.pin,
      issuedAt: result.issuedAt,
      expiresAt: result.expiresAt,
    });
  } catch (error) {
    handleServiceError(res, error);
  }
});

// Driver verifies passenger pickup PIN (ARRIVING -> IN_PROGRESS)
router.post("/:requestId/verify-pickup", protect, async (req, res) => {
  try {
    const { pin, rideId } = req.body || {};
    const result = await verifyPickupPin({
      requestId: req.params.requestId,
      rideId,
      driverId: req.user.id,
      driverRole: req.user.role,
      pin,
    });
    res.status(200).json({
      verified: true,
      requestId: String(result.joinRequest._id),
      rideId: String(result.ride._id),
      lifecycleStatus: result.joinRequest.lifecycleStatus,
      tripStatus: result.joinRequest.tripStatus,
      verifiedAt: result.verifiedAt,
      joinRequest: result.joinRequest,
    });
  } catch (error) {
    handleServiceError(res, error);
  }
});

// Driver marks passenger as picked up (enforces PIN verification)
router.put("/:requestId/pickup", protect, async (req, res) => {
  try {
    const joinRequest = await JoinRequest.findById(req.params.requestId);
    if (!joinRequest) {
      return res.status(404).json({ message: "Join request not found" });
    }

    const ride = await Ride.findById(joinRequest.ride);
    if (!ride || ride.driver.toString() !== req.user.id) {
      return res.status(403).json({ message: "Not authorized" });
    }

    // Check if already picked up
    if (joinRequest.tripStatus?.pickedUp) {
      return res.status(400).json({
        code: "RIDE_ALREADY_STARTED",
        message: "Passenger has already been picked up",
      });
    }

    // Validate request status
    if (joinRequest.status !== "accepted") {
      return res.status(400).json({
        message: "Can only pick up passengers from accepted requests",
      });
    }

    // Verify client is still in the ride
    const client = await Client.findById(joinRequest.client);
    if (!client || client.inRide?.toString() !== ride._id.toString()) {
      return res.status(400).json({
        message: "Client is no longer in this ride",
      });
    }

    const providedPin = req.body?.pin;
    if (!providedPin) {
      return res.status(403).json({
        code: "PIN_REQUIRED",
        message:
          "Pickup PIN verification is required before starting the ride",
      });
    }

    const result = await verifyPickupPin({
      requestId: req.params.requestId,
      rideId: String(ride._id),
      driverId: req.user.id,
      driverRole: req.user.role,
      pin: providedPin,
    });

    res.json(result.joinRequest);
  } catch (error) {
    handleServiceError(res, error);
  }
});

// Driver marks passenger as dropped off (IN_PROGRESS -> COMPLETED)
router.put("/:requestId/dropoff", protect, async (req, res) => {
  try {
    const joinRequest = await JoinRequest.findById(req.params.requestId);
    if (!joinRequest) {
      return res.status(404).json({ message: "Join request not found" });
    }

    // Validate request status
    if (joinRequest.status !== "accepted") {
      return res.status(400).json({
        message: "Can only drop off passengers from accepted requests",
      });
    }

    // Check if already dropped off
    if (joinRequest.tripStatus?.droppedOff) {
      return res.status(400).json({
        message: "Passenger has already been dropped off",
      });
    }

    // Check if picked up / verified first
    if (
      !joinRequest.tripStatus?.pickedUp ||
      resolveBookingLifecycleState(joinRequest) !== BOOKING_STATES.IN_PROGRESS
    ) {
      return res.status(400).json({
        message: "Cannot drop off passenger before pickup",
      });
    }

    const ride = await Ride.findById(joinRequest.ride);
    if (!ride || ride.driver.toString() !== req.user.id) {
      return res.status(403).json({ message: "Not authorized" });
    }

    // Verify client is still in the ride
    const client = await Client.findById(joinRequest.client);
    if (!client || client.inRide?.toString() !== ride._id.toString()) {
      return res.status(400).json({
        message: "Client is no longer in this ride",
      });
    }

    // Remove client from ride's passengers
    ride.passengers = ride.passengers.filter(
      (passenger) => passenger.toString() !== joinRequest.client.toString(),
    );
    ride.availableSeats += 1;

    const now = new Date();
    joinRequest.tripStatus = joinRequest.tripStatus || {};
    joinRequest.tripStatus.droppedOff = true;
    joinRequest.tripStatus.droppedOffAt = now;
    joinRequest.status = "finished";
    joinRequest.lifecycleStatus = BOOKING_STATES.COMPLETED;
    joinRequest.finishedAt = now;
    joinRequest.locationSharingEnabled = false;

    // Save both ride and join request
    await Promise.all([ride.save(), joinRequest.save()]);

    // Update client's inRide status
    if (client) {
      client.inRide = null;
      client.pickup = null;
      client.dropoff = null;
      await client.save();
    }

    // Send notification to client
    const notification = new Notification({
      recipient: joinRequest.client,
      type: "destination_reached",
      message: "You have reached your destination.",
      ride: joinRequest.ride,
    });
    await notification.save();

    await broadcastRideStatus({
      rideId: ride._id,
      ride,
      booking: joinRequest,
      eventReason: "passenger_dropped_off",
    });

    res.json(joinRequest);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Passenger toggles live location sharing consent for this booking
router.put("/:requestId/location-sharing", protect, async (req, res) => {
  try {
    if (req.user.role !== "client") {
      return res
        .status(403)
        .json({ message: "Only passengers can update location sharing" });
    }

    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") {
      return res
        .status(400)
        .json({ message: "enabled must be a boolean" });
    }

    const joinRequest = await JoinRequest.findById(req.params.requestId);
    if (!joinRequest) {
      return res.status(404).json({ message: "Join request not found" });
    }

    if (String(joinRequest.client) !== String(req.user.id)) {
      return res.status(403).json({ message: "Not authorized" });
    }

    if (joinRequest.status !== "accepted") {
      return res.status(400).json({
        message: "Location sharing is only available for active accepted rides",
      });
    }

    joinRequest.locationSharingEnabled = enabled;
    await joinRequest.save();

    emitToRide(joinRequest.ride, "location:sharing_updated", {
      rideId: String(joinRequest.ride),
      requestId: String(joinRequest._id),
      passengerId: String(joinRequest.client),
      enabled,
      timestamp: new Date().toISOString(),
    });

    res.status(200).json({
      requestId: String(joinRequest._id),
      rideId: String(joinRequest.ride),
      locationSharingEnabled: joinRequest.locationSharingEnabled,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Update payment status
router.put("/:requestId/payment", protect, async (req, res) => {
  try {
    const { status, method, transactionId } = req.body;
    const joinRequest = await JoinRequest.findById(req.params.requestId);
    if (!joinRequest) {
      return res.status(404).json({ message: "Join request not found" });
    }

    const ride = await Ride.findById(joinRequest.ride);
    if (!ride) {
      return res.status(404).json({ message: "Ride not found" });
    }

    const isClient = String(joinRequest.client) === String(req.user.id);
    const isDriver = String(ride.driver) === String(req.user.id);
    if (!isClient && !isDriver) {
      return res.status(403).json({ message: "Not authorized" });
    }

    joinRequest.payment = joinRequest.payment || {};
    joinRequest.payment.status = status;
    joinRequest.payment.method = method;
    joinRequest.payment.transactionId = transactionId;
    if (status === "completed") {
      joinRequest.payment.paidAt = new Date();
    }
    await joinRequest.save();

    const notification = new Notification({
      recipient: ride.driver,
      type: status === "completed" ? "payment_received" : "payment_failed",
      message:
        status === "completed"
          ? "Payment has been received for the ride."
          : "Payment has failed for the ride.",
      ride: joinRequest.ride,
    });
    await notification.save();

    res.json(joinRequest);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all pending join requests for a ride (for driver/passengers)
router.get("/pending/:rideId", protect, async (req, res) => {
  try {
    const rideId = req.params.rideId;
    const ride = await Ride.findById(rideId).select("driver passengers").lean();
    if (!ride) {
      return res.status(404).json({ message: "Ride not found" });
    }

    const isDriver = String(ride.driver) === String(req.user.id);
    const isPassenger = (ride.passengers || []).some(
      (p) => String(p) === String(req.user.id),
    );
    if (!isDriver && !isPassenger) {
      return res
        .status(403)
        .json({ message: "Not authorized to view pending requests for this ride" });
    }

    const pendingRequests = await JoinRequest.find({
      ride: rideId,
      status: "pending",
      client: { $ne: req.user.id },
    }).populate("client", "firstName lastName phoneNumber email");

    const formattedRequests = pendingRequests.map((request) => ({
      _id: request._id,
      client: {
        _id: request.client._id,
        firstName: request.client.firstName,
        lastName: request.client.lastName,
        phoneNumber: request.client.phoneNumber,
        email: request.client.email,
        age: request.client.age,
        id: request.client._id?.toString() || request.client.id,
      },
      pickup: request.pickup || {},
      dropoff: request.dropoff || {},
      price: request.price,
      distance: request.distance,
      status: request.status,
      lifecycleStatus: resolveBookingLifecycleState(request),
    }));

    res.status(200).json(formattedRequests);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Approve or reject a join request
router.put("/:requestId/approve", protect, async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const requestId = req.params.requestId;
    const { approved } = req.body;

    if (typeof approved !== "boolean") {
      return res
        .status(400)
        .json({ message: "Approval status must be a boolean" });
    }

    const joinRequest = await JoinRequest.findById(requestId).populate("ride");
    if (!joinRequest) {
      return res.status(404).json({ message: "Join request not found" });
    }

    // Don't allow changes to finished/cancelled/rejected requests
    if (
      ["finished", "cancelled", "rejected"].includes(joinRequest.status)
    ) {
      return res.status(400).json({
        message: "Cannot modify a finished or terminal request",
      });
    }

    const ride = joinRequest.ride;
    if (!ride) {
      return res.status(404).json({ message: "Ride not found" });
    }

    // Only driver or ride passengers can approve/reject
    const isDriver = ride.driver.toString() === userId;
    const isPassenger =
      ride.passengers &&
      ride.passengers.map((p) => p.toString()).includes(userId);
    if (!(isDriver || isPassenger)) {
      return res
        .status(403)
        .json({ message: "Not authorized to approve/reject this request" });
    }

    // Find the approval entry for this user
    const approval = joinRequest.approvals.find(
      (a) => a.user.toString() === userId && a.role === userRole,
    );
    if (!approval) {
      return res.status(404).json({
        message: "You are not authorized to approve/reject this request",
      });
    }
    if (approval.approved !== null) {
      return res
        .status(400)
        .json({ message: "You have already responded to this join request" });
    }
    approval.approved = approved;

    // Check if all approvals are true or any is false
    const allApproved = joinRequest.approvals.every((a) => a.approved === true);
    const anyRejected = joinRequest.approvals.some((a) => a.approved === false);

    if (anyRejected) {
      joinRequest.status = "rejected";
      joinRequest.lifecycleStatus = BOOKING_STATES.REJECTED;
      joinRequest.requestedAt = null;

      // Track rejected clients
      await Ride.updateOne(
        { _id: ride._id },
        { $addToSet: { rejectedClients: joinRequest.client } },
      );

      // Send notification to client about rejection
      const notification = new Notification({
        recipient: joinRequest.client,
        type: "request_rejected",
        message: "Your ride request has been rejected.",
        ride: joinRequest.ride._id || joinRequest.ride,
      });
      await notification.save();
    } else if (allApproved) {
      joinRequest.status = "accepted";
      joinRequest.lifecycleStatus = BOOKING_STATES.ACCEPTED;
      joinRequest.requestedAt = null;

      // Add client to ride.passengers if not already present atomically
      if (
        !ride.passengers.some(
          (passengerId) => String(passengerId) === String(joinRequest.client),
        )
      ) {
        const updatedRide = await Ride.findOneAndUpdate(
          { _id: ride._id, availableSeats: { $gt: 0 } },
          {
            $addToSet: { passengers: joinRequest.client },
            $inc: { availableSeats: -1 },
          },
          { new: true },
        );

        if (!updatedRide) {
          joinRequest.status = "rejected";
          joinRequest.lifecycleStatus = BOOKING_STATES.REJECTED;
          await joinRequest.save();
          return res
            .status(400)
            .json({ message: "No available seats to accept request" });
        }
      }

      await syncRideStateFromAction(ride._id, RIDE_STATES.ACCEPTED);

      // Set inRide, pickup, dropoff for the client
      const client = await Client.findById(joinRequest.client);
      if (client) {
        client.inRide = ride._id;
        client.pickup = joinRequest.pickup;
        client.dropoff = joinRequest.dropoff;
        await client.save();
      }

      // Send notification to client about acceptance
      const notification1 = new Notification({
        recipient: joinRequest.client,
        type: "ride_accepted",
        message: "Your ride request has been accepted.",
        ride: joinRequest.ride._id || joinRequest.ride,
      });
      await notification1.save();
      // Send request_accepted notification as well
      const notification2 = new Notification({
        recipient: joinRequest.client,
        type: "request_accepted",
        message: "Your join request has been accepted.",
        ride: joinRequest.ride._id || joinRequest.ride,
      });
      await notification2.save();
    }

    await joinRequest.save();

    // Generate pickup PIN only AFTER acceptance is persisted (never expose PIN in driver response)
    if (joinRequest.status === "accepted") {
      await issuePickupPin({
        requestId: joinRequest._id,
        rideId: ride._id,
        clientId: joinRequest.client,
      });
    }

    if (joinRequest.status === "accepted" || joinRequest.status === "rejected") {
      await broadcastRideStatus({
        rideId: ride._id,
        booking: joinRequest,
        eventReason:
          joinRequest.status === "accepted"
            ? "join_request_accepted"
            : "join_request_rejected",
      });
    }

    const finalStatus = joinRequest.status;
    const message =
      finalStatus === "accepted"
        ? "Join request fully accepted"
        : finalStatus === "rejected"
          ? "Join request rejected"
          : "Approval recorded; awaiting other approvals";

    res.status(200).json({
      actionApplied: true,
      finalStatus,
      status: finalStatus,
      lifecycleStatus: resolveBookingLifecycleState(joinRequest),
      message,
      requestId: joinRequest._id,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Cancel a join request by the client (soft-cancel, keep history)
router.delete("/:requestId", protect, async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const requestId = req.params.requestId;

    if (userRole !== "client") {
      return res
        .status(403)
        .json({ message: "Only clients can cancel join requests" });
    }

    const joinRequest = await JoinRequest.findById(requestId);
    if (!joinRequest) {
      return res.status(404).json({ message: "Join request not found" });
    }
    if (joinRequest.client.toString() !== userId) {
      return res.status(403).json({
        message: "You are not authorized to cancel this join request",
      });
    }
    if (joinRequest.status !== "pending" && joinRequest.status !== "accepted") {
      return res.status(400).json({
        message: "Only pending or accepted requests can be cancelled",
      });
    }
    if (joinRequest.tripStatus?.pickedUp) {
      return res.status(400).json({
        message: "Cannot cancel a booking after pickup is already in progress",
      });
    }

    // Fetch the ride to get the driver
    const ride = await Ride.findById(joinRequest.ride);

    if (joinRequest.status === "accepted" && ride) {
      ride.passengers = ride.passengers.filter((p) => p.toString() !== userId);
      ride.availableSeats += 1;
      await ride.save();

      const client = await Client.findById(userId);
      if (client) {
        client.inRide = null;
        client.pickup = null;
        client.dropoff = null;
        await client.save();
      }
    }

    const now = new Date();
    joinRequest.status = "cancelled";
    joinRequest.lifecycleStatus = BOOKING_STATES.CANCELLED;
    joinRequest.cancelledAt = now;
    joinRequest.requestedAt = null;
    joinRequest.locationSharingEnabled = false;
    if (joinRequest.pickupVerification) {
      joinRequest.pickupVerification.invalidated = true;
      joinRequest.pickupVerification.invalidatedAt = now;
      joinRequest.pickupVerification.invalidationReason = "booking_cancelled";
    }
    await joinRequest.save();

    // Notify the driver if ride exists
    if (ride) {
      const notificationToDriver = new Notification({
        recipient: ride.driver,
        type: "request_cancelled",
        message: "A client has cancelled their join request.",
        ride: ride._id,
      });
      await notificationToDriver.save();
      // Notify the client as well
      const notificationToClient = new Notification({
        recipient: userId,
        type: "request_cancelled",
        message: "You have cancelled your join request.",
        ride: ride._id,
      });
      await notificationToClient.save();

      await broadcastRideStatus({
        rideId: ride._id,
        ride,
        booking: joinRequest,
        eventReason: "booking_cancelled",
      });
    }

    res.status(200).json({ message: "Join request cancelled successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
