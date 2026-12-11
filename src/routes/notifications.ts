import { Router, Request, Response } from "express";
import {
  getDb,
  markAllNotificationsReadInDb,
  upsertNotificationInDb,
  upsertUserInDb,
} from "../db";
import { Server } from "socket.io";
import { NotificationItem } from "../types";
import { requireAuth } from "../middleware/auth";
import { sendExpoPushNotification } from "../lib/pushNotifications";

export function createNotificationsRouter(io: Server) {
  const router = Router();

  // Get Notifications for authenticated User
  router.get("/", requireAuth, async (req: Request, res: Response) => {
    try {
      const userId = req.auth!.userId;
      const db = await getDb();
      const notifications = db.notifications[userId] || [
        {
          id: "n_default",
          userId,
          type: "system",
          title: "Welcome to AnimalTok!",
          message: "Explore pet videos, connect with handlers, and enjoy pet events!",
          timestamp: "1h ago",
          read: false
        }
      ];

      res.json(notifications);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch notifications" });
    }
  });

  // Mark Notifications as read
  router.post("/read-all", requireAuth, async (req: Request, res: Response) => {
    try {
      const userId = req.auth!.userId;
      const db = await getDb();

      if (db.notifications[userId]) {
        db.notifications[userId].forEach(n => { n.read = true; });
      }
      await markAllNotificationsReadInDb(userId);

      // Real-time emit to user room that notifications are read
      io.to(`user_${userId}`).emit("notifications_cleared", { userId });

      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "Failed to mark notifications as read" });
    }
  });

  // Create & send notification directly
  router.post("/send", requireAuth, async (req: Request, res: Response) => {
    try {
      const { userId, type, title, message, threadId } = req.body;
      const targetUserId = req.auth!.isAdmin && userId ? String(userId) : req.auth!.userId;
      if (!title || !message) {
        return res.status(400).json({ error: "title and message are required" });
      }

      const db = await getDb();
      const newNotification: NotificationItem = {
        id: `n_${Date.now()}`,
        userId: targetUserId,
        type: type || "system",
        title,
        message,
        timestamp: "Just now",
        read: false,
        threadId,
      };

      if (!db.notifications[targetUserId]) db.notifications[targetUserId] = [];
      db.notifications[targetUserId].unshift(newNotification);
      await upsertNotificationInDb(newNotification);

      // Real-time broadcast to the user's personal socket room
      io.to(`user_${targetUserId}`).emit("new_notification", newNotification);
      const targetUser = db.users[targetUserId];
      if (targetUser?.pushToken) {
        await sendExpoPushNotification(
          targetUser.pushToken,
          newNotification.title,
          newNotification.message,
          { threadId: threadId || undefined, notificationId: newNotification.id }
        );
      }

      res.status(201).json(newNotification);
    } catch (err) {
      res.status(500).json({ error: "Failed to dispatch notification" });
    }
  });

  // Register push notification token for authenticated user
  router.post("/register-token", requireAuth, async (req: Request, res: Response): Promise<any> => {
    try {
      const userId = req.auth!.userId;
      const { pushToken } = req.body;
      if (!pushToken) {
        return res.status(400).json({ error: "pushToken is required" });
      }

      const db = await getDb();
      if (db.users[userId]) {
        db.users[userId].pushToken = pushToken;
        await upsertUserInDb(db.users[userId]);
        console.log(`📱 Push token registered for user ${userId}: ${pushToken.slice(0, 24)}...`);
      }

      return res.json({ success: true, message: "Push token registered successfully" });
    } catch (err) {
      console.error("Failed to register push token:", err);
      return res.status(500).json({ error: "Failed to register push token" });
    }
  });

  return router;
}
