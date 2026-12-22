const {
  BOOKING_STATES,
  RIDE_STATES,
  assertBookingTransition,
  assertRideTransition,
} = require("../../services/rideLifecycleService");

describe("Ride & Booking Lifecycle State Machine", () => {
  describe("Booking state transitions", () => {
    it("allows REQUESTED -> ACCEPTED, REJECTED, CANCELLED", () => {
      expect(() =>
        assertBookingTransition(BOOKING_STATES.REQUESTED, BOOKING_STATES.ACCEPTED),
      ).not.toThrow();
      expect(() =>
        assertBookingTransition(BOOKING_STATES.REQUESTED, BOOKING_STATES.REJECTED),
      ).not.toThrow();
      expect(() =>
        assertBookingTransition(BOOKING_STATES.REQUESTED, BOOKING_STATES.CANCELLED),
      ).not.toThrow();
    });

    it("blocks skipping ARRIVING or starting IN_PROGRESS without PIN verification", () => {
      expect(() =>
        assertBookingTransition(
          BOOKING_STATES.REQUESTED,
          BOOKING_STATES.IN_PROGRESS,
          { pickupVerified: true },
        ),
      ).toThrow(/Cannot transition/);

      expect(() =>
        assertBookingTransition(
          BOOKING_STATES.ACCEPTED,
          BOOKING_STATES.IN_PROGRESS,
          { pickupVerified: true },
        ),
      ).toThrow(/Cannot transition/);

      expect(() =>
        assertBookingTransition(
          BOOKING_STATES.ARRIVING,
          BOOKING_STATES.IN_PROGRESS,
          { pickupVerified: false },
        ),
      ).toThrow(/Pickup PIN verification is required/);
    });

    it("allows ARRIVING -> IN_PROGRESS only when pickupVerified=true", () => {
      expect(() =>
        assertBookingTransition(
          BOOKING_STATES.ARRIVING,
          BOOKING_STATES.IN_PROGRESS,
          { pickupVerified: true },
        ),
      ).not.toThrow();
    });

    it("allows IN_PROGRESS -> COMPLETED and blocks transitions out of terminal states", () => {
      expect(() =>
        assertBookingTransition(
          BOOKING_STATES.IN_PROGRESS,
          BOOKING_STATES.COMPLETED,
        ),
      ).not.toThrow();

      for (const terminal of [
        BOOKING_STATES.COMPLETED,
        BOOKING_STATES.CANCELLED,
        BOOKING_STATES.REJECTED,
      ]) {
        for (const target of Object.values(BOOKING_STATES)) {
          expect(() =>
            assertBookingTransition(terminal, target, { pickupVerified: true }),
          ).toThrow();
        }
      }
    });
  });

  describe("Ride state transitions", () => {
    it("allows forward lifecycle progression and cancellation", () => {
      expect(() =>
        assertRideTransition(RIDE_STATES.CREATED, RIDE_STATES.ACCEPTED),
      ).not.toThrow();
      expect(() =>
        assertRideTransition(RIDE_STATES.ACCEPTED, RIDE_STATES.ARRIVING),
      ).not.toThrow();
      expect(() =>
        assertRideTransition(RIDE_STATES.ARRIVING, RIDE_STATES.IN_PROGRESS),
      ).not.toThrow();
      expect(() =>
        assertRideTransition(RIDE_STATES.IN_PROGRESS, RIDE_STATES.COMPLETED),
      ).not.toThrow();
      expect(() =>
        assertRideTransition(RIDE_STATES.ARRIVING, RIDE_STATES.CANCELLED),
      ).not.toThrow();
    });

    it("blocks transitions out of COMPLETED and CANCELLED", () => {
      expect(() =>
        assertRideTransition(RIDE_STATES.COMPLETED, RIDE_STATES.IN_PROGRESS),
      ).toThrow();
      expect(() =>
        assertRideTransition(RIDE_STATES.CANCELLED, RIDE_STATES.CREATED),
      ).toThrow();
    });
  });
});
