import { Router, Request, Response } from "express";
import { getDb, upsertEventInDb } from "../db";
import { EventItem } from "../types";
import { uploadUrlOrBase64ToCloudinary } from "../lib/cloudinary";
import { requireAuth } from "../middleware/auth";

export const eventsRouter = Router();

// Get Events (supports ?organizerId=...)
eventsRouter.get("/", async (req: Request, res: Response) => {
  try {
    const { organizerId } = req.query;
    const db = await getDb();
    let list = Object.values(db.events);
    if (organizerId) {
      list = list.filter((e) => e.organizerId === organizerId);
    }
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch events" });
  }
});

// Create new Event (Free or Paid)
eventsRouter.post("/", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const authUserId = req.auth!.userId;
    let {
      title,
      date,
      time,
      location,
      category,
      petType,
      description,
      image,
      organizerId,
      organizerName,
      isPaid,
      ticketPrice,
      currency,
      capacity,
    } = req.body;

    if (!title) {
      return res.status(400).json({ error: "Event title is required." });
    }

    const db = await getDb();

    // If image is base64, upload to Cloudinary
    if (image && image.startsWith("data:")) {
      try {
        const up = await uploadUrlOrBase64ToCloudinary(image, "animaltok/events", "image");
        image = up.secure_url;
      } catch (err) {
        console.warn("Cloudinary event image upload error:", err);
      }
    }

    let resolvedOrganizerId = authUserId;
    if (organizerId && (organizerId === authUserId || db.animals?.[organizerId]?.handlerId === authUserId)) {
      resolvedOrganizerId = organizerId;
    }
    const user = db.users[authUserId];
    const eventId = `evt_${Date.now()}`;

    const isNaira =
      currency === "₦" ||
      String(currency || "").toUpperCase() === "NGN" ||
      String(ticketPrice || "").includes("₦");
    const currencySymbol = isNaira ? "₦" : "$";
    const numericPrice = typeof ticketPrice === "number"
      ? ticketPrice
      : parseFloat(String(ticketPrice || "0").replace(/[^0-9.]/g, "")) || 0;

    const newEvent: EventItem = {
      id: eventId,
      title: title.trim(),
      date: date || "Upcoming Weekend",
      time: time || "10:00 AM",
      location: location || "Local Community Dog Park",
      image: image || "https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=600&fit=crop",
      attendeesCount: 1,
      category: category || "Meetup",
      petType: petType || "all",
      description: description || "Join us for a friendly pet community gathering!",
      organizerId: resolvedOrganizerId,
      organizerName: organizerName || (user ? user.name : "Animandler Host"),
      isAttending: true,
      isPaid: Boolean(isPaid && numericPrice > 0),
      ticketPrice:
        numericPrice > 0
          ? `${currencySymbol}${isNaira ? Math.round(numericPrice).toLocaleString() : numericPrice.toFixed(2)}`
          : "Free",
      currency: currencySymbol,
      capacity: capacity ? Number(capacity) : 50,
      ticketsSold: isPaid ? 1 : 0,
      status: "upcoming",
    };

    db.events[eventId] = newEvent;
    await upsertEventInDb(newEvent);

    return res.status(201).json(newEvent);
  } catch (err: any) {
    console.error("Failed to create event:", err);
    return res.status(500).json({ error: "Failed to create event" });
  }
});

// Toggle RSVP for Event
eventsRouter.post("/:id/rsvp", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const event = db.events[id];

    if (!event) return res.status(404).json({ error: "Event not found" });

    event.isAttending = !event.isAttending;
    if (event.isAttending) {
      event.attendeesCount += 1;
    } else {
      event.attendeesCount = Math.max(0, event.attendeesCount - 1);
    }

    await upsertEventInDb(event);

    res.json({ isAttending: event.isAttending, attendeesCount: event.attendeesCount });
  } catch (err) {
    res.status(500).json({ error: "Failed to RSVP" });
  }
});

// Cancel Event
eventsRouter.post("/:id/cancel", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const event = db.events[id];

    if (!event) return res.status(404).json({ error: "Event not found" });
    const ownerAnimal = event.organizerId ? db.animals?.[event.organizerId] : undefined;
    const isOwner =
      event.organizerId === req.auth!.userId ||
      ownerAnimal?.handlerId === req.auth!.userId ||
      req.auth!.isAdmin;
    if (!isOwner) return res.status(403).json({ error: "Not authorized to cancel this event" });

    event.status = "cancelled";

    await upsertEventInDb(event);

    return res.json({
      success: true,
      status: "cancelled",
      message: "Event cancelled successfully.",
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to cancel event" });
  }
});

// Complete Event
eventsRouter.post("/:id/complete", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const event = db.events[id];

    if (!event) return res.status(404).json({ error: "Event not found" });
    const ownerAnimal = event.organizerId ? db.animals?.[event.organizerId] : undefined;
    const isOwner =
      event.organizerId === req.auth!.userId ||
      ownerAnimal?.handlerId === req.auth!.userId ||
      req.auth!.isAdmin;
    if (!isOwner) return res.status(403).json({ error: "Not authorized to complete this event" });

    event.status = "completed";

    await upsertEventInDb(event);

    return res.json({
      success: true,
      status: "completed",
      message: "Event marked completed.",
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to complete event" });
  }
});
