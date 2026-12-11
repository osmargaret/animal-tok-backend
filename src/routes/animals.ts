import { Router, Request, Response } from "express";
import { getDb, setFollowInDb, upsertAnimalInDb, upsertNotificationInDb, upsertUserInDb } from "../db";
import { Server } from "socket.io";
import { optionalAuth, requireAuth } from "../middleware/auth";
import { sendExpoPushNotification } from "../lib/pushNotifications";

export function createAnimalsRouter(io: Server) {
  const router = Router();

  // Check follow status for the signed-in user. A userId query is ignored.
  const handleCheckFollow = async (req: Request, res: Response) => {
    const animalId = String(req.query.animalId || "");
    const userId = req.auth?.userId ? String(req.auth.userId) : "";
    if (!animalId || !userId) return res.json({ isFollowing: false });

    try {
      const db = await getDb();
      let targetId = animalId;
      if (!db.animals[animalId]) {
        const found = Object.entries(db.animals).find(
          ([key, a]) =>
            key.toLowerCase() === animalId.toLowerCase() ||
            a.id.toLowerCase() === animalId.toLowerCase() ||
            a.name.toLowerCase() === animalId.toLowerCase() ||
            a.username.toLowerCase() === animalId.toLowerCase() ||
            a.username.toLowerCase() === `@${animalId.toLowerCase()}`
        );
        if (found) {
          targetId = found[0];
        } else {
          const u =
            db.users?.[animalId] ||
            Object.values(db.users || {}).find(
              (usr) =>
                usr.id.toLowerCase() === animalId.toLowerCase() ||
                usr.username?.toLowerCase() === animalId.toLowerCase() ||
                usr.username?.toLowerCase() === animalId.toLowerCase().replace(/^@/, "")
            );
          if (u) targetId = u.id;
        }
      }
      const isFollowing = !!(db.follows[`${userId}_${targetId}`] || db.follows[`${userId}_${animalId}`]);
      res.json({ isFollowing });
    } catch (err) {
      res.json({ isFollowing: false });
    }
  };
  router.get("/follow/check", optionalAuth, handleCheckFollow);
  router.get("/check", optionalAuth, handleCheckFollow);

  // List all animals
  router.get("/", async (req: Request, res: Response) => {
    try {
      const db = await getDb();
      res.json(Object.values(db.animals));
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch animals" });
    }
  });

  // Get animal by ID (or name / username)
  router.get("/:id", async (req: Request, res: Response): Promise<any> => {
    try {
      const id = String(req.params.id);
      const db = await getDb();
      let animal = db.animals[id];
      if (!animal) {
        animal = Object.values(db.animals).find(
          (a) =>
            a.id.toLowerCase() === id.toLowerCase() ||
            a.name.toLowerCase() === id.toLowerCase() ||
            a.username.toLowerCase() === id.toLowerCase() ||
            a.username.toLowerCase() === `@${id.toLowerCase()}`
        );
      }
      if (!animal) {
        const u =
          db.users?.[id] ||
          Object.values(db.users || {}).find(
            (usr) =>
              usr.id.toLowerCase() === id.toLowerCase() ||
              usr.username?.toLowerCase() === id.toLowerCase() ||
              usr.username?.toLowerCase() === id.toLowerCase().replace(/^@/, "")
          );
        if (u) {
          const userFollowerCount = Object.keys(db.follows || {}).filter(
            (k) => db.follows[k] && (k.endsWith(`_${u.id}`) || k.endsWith(`_${id}`))
          ).length;
          const displayName = u.businessName || u.clinicName || u.name;
          const normalizedHandle = u.username
            ? u.username.startsWith("@")
              ? u.username
              : `@${u.username}`
            : `@${displayName.toLowerCase().replace(/\s+/g, "")}`;
          return res.json({
            id: u.id,
            name: displayName,
            username: normalizedHandle,
            avatar: u.avatar || "🐾",
            coverImage: "https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=800&auto=format&fit=crop&q=80",
            breed: u.role === "vet" ? "Veterinary Care" : u.accountType === "business" ? "Pet Business" : "Handler",
            age: "",
            location: "Global",
            bio: u.bio || "",
            handlerId: u.id,
            handlerName: u.name,
            handler: u.name,
            followersCount: userFollowerCount,
            followers: userFollowerCount,
            followingCount: 0,
            photos: u.avatar && u.avatar.startsWith("http") ? [u.avatar] : [],
            isVerified: Boolean((u as any).isVerified),
          });
        }
      }
      if (!animal) return res.status(404).json({ error: "Animal profile not found" });

      return res.json({
        ...animal,
        followers: animal.followersCount ?? 0,
        handler: animal.handlerName || "Alex Morgan",
      });
    } catch (err) {
      return res.status(500).json({ error: "Failed to fetch animal profile" });
    }
  });

  // Toggle Follow / Unfollow
  const handleToggleFollow = async (req: Request, res: Response) => {
    const { animalId } = req.body;
    const userId = req.auth!.userId;
    if (!animalId) return res.status(400).json({ error: "animalId is required" });

    try {
      const db = await getDb();
      let animal = db.animals[animalId];
      let targetId = animalId;

      if (!animal) {
        const found = Object.entries(db.animals).find(
          ([key, a]) =>
            key.toLowerCase() === animalId.toLowerCase() ||
            a.id.toLowerCase() === animalId.toLowerCase() ||
            a.name.toLowerCase() === animalId.toLowerCase() ||
            a.username.toLowerCase() === animalId.toLowerCase() ||
            a.username.toLowerCase() === `@${animalId.toLowerCase()}`
        );
        if (found) {
          targetId = found[0];
          animal = found[1];
        }
      }

      if (!animal) {
        const userTarget =
          db.users?.[animalId] ||
          Object.values(db.users || {}).find(
            (usr) =>
              usr.id.toLowerCase() === animalId.toLowerCase() ||
              usr.username?.toLowerCase() === animalId.toLowerCase() ||
              usr.username?.toLowerCase() === animalId.toLowerCase().replace(/^@/, "")
          );
        if (!userTarget) return res.status(404).json({ error: "Animal not found" });

        targetId = userTarget.id;
        const followKey1 = `${userId}_${targetId}`;
        const followKey2 = `${userId}_${animalId}`;
        let isFollowing = false;
        let followNotif: any = null;

        if (db.follows[followKey1] || db.follows[followKey2]) {
          delete db.follows[followKey1];
          delete db.follows[followKey2];
        } else {
          db.follows[followKey1] = true;
          db.follows[followKey2] = true;
          isFollowing = true;
          followNotif = {
            id: `n_${Date.now()}`,
            userId: targetId,
            type: "follow",
            title: "New Follower",
            message: `Someone started following ${userTarget.businessName || userTarget.clinicName || userTarget.name}!`,
            timestamp: "Just now",
            read: false,
          };
          if (!db.notifications[targetId]) db.notifications[targetId] = [];
          db.notifications[targetId].unshift(followNotif);
        }

        const nextCount = Object.keys(db.follows || {}).filter(
          (k) => db.follows[k] && (k.endsWith(`_${targetId}`) || k.endsWith(`_${animalId}`))
        ).length;

        await setFollowInDb(userId, targetId, isFollowing, nextCount);
        if (followNotif) {
          await upsertNotificationInDb(followNotif);
          io.to(`user_${targetId}`).emit("new_notification", followNotif);
          const pushToken = db.users[targetId]?.pushToken;
          if (pushToken) {
            await sendExpoPushNotification(pushToken, followNotif.title, followNotif.message, {
              type: "follow",
            });
          }
        }

        io.to(`profile_${targetId}`).emit("followers_updated", { animalId: targetId, followerCount: nextCount });
        io.to(`profile_${animalId}`).emit("followers_updated", { animalId, followerCount: nextCount });
        io.emit("followers_updated", { animalId: targetId, followerCount: nextCount });

        return res.json({ isFollowing, followerCount: nextCount });
      }

      const followKey1 = `${userId}_${targetId}`;
      const followKey2 = `${userId}_${animalId}`;
      let isFollowing = false;

      let followNotif: any = null;
      if (db.follows[followKey1] || db.follows[followKey2]) {
        delete db.follows[followKey1];
        delete db.follows[followKey2];
        animal.followersCount = Math.max(0, (animal.followersCount || 1) - 1);
      } else {
        db.follows[followKey1] = true;
        db.follows[followKey2] = true;
        animal.followersCount = (animal.followersCount || 0) + 1;
        isFollowing = true;

        if (animal.handlerId) {
          followNotif = {
            id: `n_${Date.now()}`,
            userId: animal.handlerId,
            type: "follow",
            title: "New Follower",
            message: `Someone started following ${animal.name}!`,
            timestamp: "Just now",
            read: false
          };
          if (!db.notifications[animal.handlerId]) db.notifications[animal.handlerId] = [];
          db.notifications[animal.handlerId].unshift(followNotif);
        }
      }

      await setFollowInDb(userId, targetId, isFollowing, animal.followersCount);
      if (followNotif) {
        await upsertNotificationInDb(followNotif);
        io.to(`user_${animal.handlerId}`).emit("new_notification", followNotif);
        const pushToken = db.users[animal.handlerId]?.pushToken;
        if (pushToken) {
          await sendExpoPushNotification(pushToken, followNotif.title, followNotif.message, {
            type: "follow",
          });
        }
      }

      // Realtime Broadcast across entire app and room
      io.to(`profile_${targetId}`).emit("followers_updated", { animalId: targetId, followerCount: animal.followersCount });
      io.to(`profile_${animalId}`).emit("followers_updated", { animalId, followerCount: animal.followersCount });
      io.emit("followers_updated", { animalId: targetId, followerCount: animal.followersCount });
      io.emit("animal_updated", animal);

      res.json({ isFollowing, followerCount: animal.followersCount });
    } catch (err) {
      res.status(500).json({ error: "Failed to toggle follow state" });
    }
  };
  router.post("/follow", requireAuth, handleToggleFollow);
  router.post("/", requireAuth, handleToggleFollow);

  // Create new pet / animal profile
  router.post("/create", requireAuth, async (req: Request, res: Response): Promise<any> => {
    try {
      const handlerId = req.auth!.userId;
      const { name, username, bio, breed, age, location, avatar, coverImage, photos, handlerName } = req.body;
      if (!name) return res.status(400).json({ error: "Animal name is required" });
      const db = await getDb();
      const handlerUser = db.users?.[handlerId];
      const id = `a_${Date.now()}`;
      const newAnimal = {
        id,
        name,
        username: username || `@${name.toLowerCase().replace(/\s+/g, "")}.pet`,
        avatar: avatar || "🐾",
        coverImage: coverImage || "https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=800&auto=format&fit=crop&q=80",
        breed: breed || "Pet",
        age: age || "1 yr",
        location: location || "Global",
        bio: bio || "",
        handlerId,
        handlerName: handlerName || handlerUser?.name || "Handler",
        followersCount: 0,
        followingCount: 0,
        photos: (photos && photos.length > 0) ? photos : (avatar && avatar.startsWith("http") ? [avatar] : ["https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=500&auto=format&fit=crop&q=80"]),
        isVerified: true,
        createdAt: new Date().toISOString()
      };
      db.animals[id] = newAnimal;
      if (handlerUser) {
        if (!Array.isArray(handlerUser.animals)) handlerUser.animals = [];
        if (!handlerUser.animals.includes(id)) handlerUser.animals.push(id);
      }
      await upsertAnimalInDb(newAnimal);
      if (handlerUser) await upsertUserInDb(handlerUser);
      io.emit("animal_created", newAnimal);
      return res.json(newAnimal);
    } catch (err) {
      return res.status(500).json({ error: "Failed to create animal profile" });
    }
  });

  // Update animal profile (photos, avatar, coverImage, bio, etc.)
  router.put("/:id", requireAuth, async (req: Request, res: Response): Promise<any> => {
    try {
      const id = String(req.params.id);
      const db = await getDb();
      const animal = db.animals[id];
      if (!animal) {
        const u =
          db.users?.[id] ||
          Object.values(db.users || {}).find(
            (usr) =>
              usr.id.toLowerCase() === id.toLowerCase() ||
              usr.username?.toLowerCase() === id.toLowerCase() ||
              usr.username?.toLowerCase() === id.toLowerCase().replace(/^@/, "")
          );
        if (u) {
          const userFollowerCount = Object.keys(db.follows || {}).filter(
            (k) => db.follows[k] && (k.endsWith(`_${u.id}`) || k.endsWith(`_${id}`))
          ).length;
          const displayName = u.businessName || u.clinicName || u.name;
          const normalizedHandle = u.username
            ? u.username.startsWith("@")
              ? u.username
              : `@${u.username}`
            : `@${displayName.toLowerCase().replace(/\s+/g, "")}`;
          return res.json({
            id: u.id,
            name: displayName,
            username: normalizedHandle,
            avatar: u.avatar || "🐾",
            coverImage: "https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=800&auto=format&fit=crop&q=80",
            breed: u.role === "vet" ? "Veterinary Care" : u.accountType === "business" ? "Pet Business" : "Handler",
            age: "",
            location: "Global",
            bio: u.bio || "",
            handlerId: u.id,
            handlerName: u.name,
            handler: u.name,
            followersCount: userFollowerCount,
            followers: userFollowerCount,
            followingCount: 0,
            photos: u.avatar && u.avatar.startsWith("http") ? [u.avatar] : [],
            isVerified: Boolean((u as any).isVerified),
          });
        }
      }
      if (!animal) return res.status(404).json({ error: "Animal profile not found" });
      if (animal.handlerId !== req.auth!.userId && !req.auth!.isAdmin) {
        return res.status(403).json({ error: "Not authorized to update this animal profile" });
      }

      const { name, username, bio, breed, age, location, avatar, coverImage, photos } = req.body;
      if (name) animal.name = name;
      if (username) animal.username = username;
      if (bio !== undefined) animal.bio = bio;
      if (breed) animal.breed = breed;
      if (age) animal.age = age;
      if (location) animal.location = location;
      if (avatar) animal.avatar = avatar;
      if (coverImage) animal.coverImage = coverImage;
      if (photos && Array.isArray(photos)) animal.photos = photos;

      await upsertAnimalInDb(animal);
      io.emit("animal_updated", animal);
      return res.json(animal);
    } catch (err) {
      return res.status(500).json({ error: "Failed to update animal profile" });
    }
  });

  return router;
}
