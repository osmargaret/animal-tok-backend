import { Router, Request, Response } from "express";
import path from "path";
import fs from "fs";
import {
  deleteRowFromDb,
  getDb,
  incrementPostShareInDb,
  setPostLikeInDb,
  upsertAnimalInDb,
  upsertCommentInDb,
  upsertPostInDb,
  upsertUserInDb,
} from "../db";
import { Server } from "socket.io";
import { Post, PostComment } from "../types";
import { uploadUrlOrBase64ToCloudinary } from "../lib/cloudinary";
import { requireAuth } from "../middleware/auth";
import { query } from "../db/postgres";

const uploadsDir = path.join(__dirname, "../../uploads");

function saveBase64Locally(data: string): string {
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
  const matches = data.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
  let ext = ".jpg";
  let buffer: Buffer;

  if (matches && matches.length === 3) {
    const mime = matches[1];
    if (mime.includes("video")) ext = ".mp4";
    else if (mime.includes("png")) ext = ".png";
    else if (mime.includes("gif")) ext = ".gif";
    else if (mime.includes("audio")) ext = ".mp3";
    buffer = Buffer.from(matches[2], "base64");
  } else {
    buffer = Buffer.from(data, "base64");
  }

  const filename = `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
  const filepath = path.join(uploadsDir, filename);
  fs.writeFileSync(filepath, buffer);
  return `/uploads/${filename}`;
}

export function createFeedRouter(io: Server) {
  const router = Router();

  router.post("/report", requireAuth, async (req: Request, res: Response) => {
    try {
      const targetType = String(req.body?.targetType || "").trim();
      const targetId = String(req.body?.targetId || "").trim();
      const reason = String(req.body?.reason || "").trim();
      const targetTitle = String(req.body?.targetTitle || "").trim().slice(0, 160);
      const allowed = ["post", "comment", "user", "profile", "product"];
      if (!allowed.includes(targetType) || !targetId || reason.length < 2) {
        return res.status(400).json({ error: "A target and a reason are required." });
      }

      const db = await getDb();
      const reporter = db.users?.[req.auth!.userId];
      const report = {
        id: `rpt_${Date.now()}`,
        targetType: targetType as "post" | "comment" | "user" | "profile" | "product",
        targetId,
        targetTitle: targetTitle || targetId,
        reason: reason.slice(0, 500),
        reporterName: reporter?.username || reporter?.name || req.auth!.userId,
        status: "pending" as const,
        createdAt: new Date().toISOString(),
      };
      if (!db.reports) db.reports = {};
      db.reports[report.id] = report;
      await query(
        `INSERT INTO reports (id, target_type, target_id, target_title, reason, reporter_name, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [report.id, report.targetType, report.targetId, report.targetTitle, report.reason, report.reporterName, report.status, report.createdAt]
      );
      res.status(201).json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || "Could not save this report." });
    }
  });

  // Get Video Feed with pagination support
  router.get("/", async (req: Request, res: Response) => {
    try {
      const db = await getDb();
      const allPosts = Object.values(db.posts)
        .filter((p: any) => !p.isSuspended)
        .sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );

      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 10));
      const focusPostId = String(req.query.focusPostId || "").trim();
      const startIndex = (page - 1) * limit;
      let paginatedPosts = allPosts.slice(startIndex, startIndex + limit);
      if (focusPostId && page === 1 && !paginatedPosts.some((p) => String(p.id) === focusPostId)) {
        const focused = allPosts.find((p) => String(p.id) === focusPostId);
        if (focused) {
          paginatedPosts = [focused, ...paginatedPosts.slice(0, Math.max(0, limit - 1))];
        }
      }
      const hasMore = startIndex + limit < allPosts.length;

      // Interleave active feed-placement ads every 4 posts (prioritized by selected rate)
      const activeAds = Object.values(db.ads || {})
        .filter((a) => {
          if (a.status !== "active") return false;
          if (a.budgetCap && (a.spentAmount || 0) >= a.budgetCap) return false;
          if (a.targetReach && a.targetReach > 0 && (a.impressions || 0) >= a.targetReach) return false;
          if (Array.isArray(a.placements) && !a.placements.includes("feed")) return false;
          return true;
        })
        .sort((a, b) => {
          const rateDiff = Number(b.unitRate || 0) - Number(a.unitRate || 0);
          if (rateDiff !== 0) return rateDiff;
          return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        });
      const feedWithAds: any[] = [];
      let adIndex = (page - 1) * 2;

      paginatedPosts.forEach((post, i) => {
        feedWithAds.push(post);
        if (activeAds.length > 0 && (i + 1) % 4 === 0) {
          const ad = activeAds[adIndex % activeAds.length];
          adIndex++;
          feedWithAds.push({
            id: ad.id,
            isAd: true,
            adType: ad.adType,
            targetType: ad.targetType,
            targetId: ad.targetId,
            ownerId: ad.ownerId,
            billingModel: ad.billingModel,
            ctaPrice: ad.ctaPrice,
            mediaUrl: ad.mediaUrl,
            videoUrl: ad.adType === 'video' ? ad.mediaUrl : undefined,
            imageUrl: ad.adType === 'image' ? ad.mediaUrl : (ad.adType === 'video' ? undefined : ad.advertiserAvatar),
            audioUrl: ad.adType === 'audio' ? ad.mediaUrl : undefined,
            title: ad.title,
            caption: ad.caption,
            advertiserName: ad.advertiserName,
            advertiserAvatar: ad.advertiserAvatar,
            sponsorBadge: ad.sponsorBadge || "Promoted",
            ctaText: ad.ctaText || "Learn More",
            ctaUrl: ad.ctaUrl,
            ctaAction: ad.ctaAction,
            targetReach: ad.targetReach,
            locationPreference: ad.locationPreference,
            petHandlerPreference: ad.petHandlerPreference,
            category: ad.category,
            likesCount: ad.impressions || 0,
            commentsCount: ad.clicks || 0,
            sharesCount: ad.views || 0,
            animalName: ad.advertiserName,
            animalUsername: `@${ad.advertiserName.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
            animalAvatar: ad.advertiserAvatar,
            createdAt: ad.createdAt,
          });
        }
      });

      res.setHeader("X-Total-Count", allPosts.length);
      res.setHeader("X-Page", page);
      res.setHeader("X-Has-More", String(hasMore));

      res.json(feedWithAds);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch feed" });
    }
  });

  // Create new Post
  router.post("/", requireAuth, async (req: Request, res: Response) => {
    try {
      const authUserId = req.auth!.userId;
      let { 
        animalId, animalName, animalUsername, animalAvatar, 
        caption, videoUrl, imageUrl, tags, audioUrl, audioName,
        filterId, filterName, filterColor, filterOpacity, filterCss 
      } = req.body;
      const db = await getDb();

      const hostUrl = `${req.protocol}://${req.get("host")}`;

      // If media is base64, try Cloudinary with 20s timeout, then fall back to local disk
      if (videoUrl && videoUrl.startsWith("data:")) {
        try {
          const up = await Promise.race([
            uploadUrlOrBase64ToCloudinary(videoUrl, "animaltok/posts", "video"),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Cloudinary timeout")), 20000))
          ]);
          videoUrl = up.secure_url;
        } catch (err) {
          console.warn("Cloudinary video base64 upload failed, saving to local disk:", err);
          const localPath = saveBase64Locally(videoUrl);
          videoUrl = `${hostUrl}${localPath}`;
        }
      }

      if (imageUrl && imageUrl.startsWith("data:")) {
        try {
          const up = await Promise.race([
            uploadUrlOrBase64ToCloudinary(imageUrl, "animaltok/posts", "image"),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Cloudinary timeout")), 15000))
          ]);
          imageUrl = up.secure_url;
        } catch (err) {
          console.warn("Cloudinary image base64 upload failed, saving to local disk:", err);
          const localPath = saveBase64Locally(imageUrl);
          imageUrl = `${hostUrl}${localPath}`;
        }
      }
      
      let animal = db.animals[animalId || ""];
      let animalCreatedOrModified = false;
      let userAnimalsModified = false;
      const authUser = db.users?.[authUserId];

      if (!animal && animalName) {
        animal = Object.values(db.animals).find(
          (a) => a.handlerId === authUserId && a.name.toLowerCase() === animalName.toLowerCase()
        );
      }
      if (!animal) {
        const newAnimalId = animalId || `a_${Date.now()}`;
        animal = {
          id: newAnimalId,
          name: animalName || authUser?.name || "Pet",
          username: animalUsername || authUser?.username || `@${(animalName || "pet").toLowerCase().replace(/\s+/g, "")}.pet`,
          avatar: animalAvatar || authUser?.avatar || "🐾",
          coverImage: "https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=800&auto=format&fit=crop&q=80",
          photos: imageUrl ? [imageUrl] : [],
          breed: "Pet",
          age: "1 yr",
          location: "Global",
          bio: "",
          handlerId: authUserId,
          handlerName: authUser?.name || "Handler",
          followersCount: 0,
          followingCount: 0,
          isVerified: true,
          createdAt: new Date().toISOString(),
        };
        db.animals[newAnimalId] = animal;
        animalCreatedOrModified = true;
        if (authUser) {
          if (!Array.isArray(authUser.animals)) authUser.animals = [];
          if (!authUser.animals.includes(newAnimalId)) {
            authUser.animals.push(newAnimalId);
            userAnimalsModified = true;
          }
        }
      } else if (animalName && (animal.handlerId === authUserId || req.auth!.isAdmin)) {
        animal.name = animalName;
        if (animalUsername) animal.username = animalUsername;
        if (animalAvatar) animal.avatar = animalAvatar;
        animalCreatedOrModified = true;
      }

      if (imageUrl && Array.isArray(animal.photos) && !animal.photos.includes(imageUrl)) {
        animal.photos.unshift(imageUrl);
        animalCreatedOrModified = true;
      }

      if (animalCreatedOrModified) {
        await upsertAnimalInDb(animal);
      }
      if (authUser && userAnimalsModified) {
        await upsertUserInDb(authUser);
      }

      const postId = `post_${Date.now()}`;
      const cleanVideoUrl = typeof videoUrl === "string" ? videoUrl.trim() : "";
      const rawImageUrl = typeof imageUrl === "string" ? imageUrl.trim() : "";
      const isVideoExt = (u: string) => /\.(mp4|mov|webm|m4v|avi|3gp)(\?.*)?$/i.test(u) || /\/video\/upload\//i.test(u);
      const deriveCloudinaryPoster = (u: string): string => {
        if (!u || !/\/video\/upload\//i.test(u)) return "";
        if (/\/video\/upload\/[^/]*f_(jpg|jpeg|png|webp)/i.test(u)) return u;
        return u
          .replace("/video/upload/", "/video/upload/so_0,f_jpg,q_auto/")
          .replace(/\.(mp4|mov|webm|m4v|avi|3gp)(\?.*)?$/i, ".jpg$2");
      };
      const resolvedImageUrl = (() => {
        if (rawImageUrl && !isVideoExt(rawImageUrl)) return rawImageUrl;
        if (cleanVideoUrl) {
          const derived = deriveCloudinaryPoster(cleanVideoUrl);
          if (derived) return derived;
          return "";
        }
        return (animal.photos && animal.photos[0]) || "https://images.unsplash.com/photo-1587300003388-59208cc962cb?w=400&h=700&fit=crop";
      })();

      const newPost: Post = {
        id: postId,
        animalId: animal.id,
        animalName: animalName || animal.name,
        animalAvatar: animalAvatar || animal.avatar,
        animalUsername: animalUsername || animal.username,
        videoUrl: cleanVideoUrl,
        imageUrl: resolvedImageUrl,
        caption: caption || "Check out my new video! 🐾",
        likesCount: 0,
        commentsCount: 0,
        sharesCount: 0,
        tags: tags || ["AnimalTok"],
        audioUrl,
        audioName,
        filterId,
        filterName,
        filterColor,
        filterOpacity: filterOpacity !== undefined ? Number(filterOpacity) : undefined,
        filterCss,
        createdAt: new Date().toISOString()
      };

      db.posts[postId] = newPost;
      await upsertPostInDb(newPost);

      // Realtime broadcast instantly
      io.emit("post_created", newPost);

      res.status(201).json(newPost);
    } catch (err) {
      res.status(500).json({ error: "Failed to create post" });
    }
  });

  // Helper to locate post by flexible ID (e.g. "1", "post_1", "p_1")
  const findPostAndKey = (db: any, id: string): { post: any; key: string } | null => {
    if (db.posts[id]) return { post: db.posts[id], key: id };
    const alt1 = id.startsWith("post_") ? id.replace("post_", "") : `post_${id}`;
    if (db.posts[alt1]) return { post: db.posts[alt1], key: alt1 };
    const alt2 = id.startsWith("p_") ? id.replace("p_", "") : `p_${id}`;
    if (db.posts[alt2]) return { post: db.posts[alt2], key: alt2 };
    const match = Object.keys(db.posts).find(
      (k) => k.replace(/^(post_|p_)/, "") === id.replace(/^(post_|p_)/, "")
    );
    if (match) return { post: db.posts[match], key: match };
    return null;
  };

  // Toggle Like on Post
  router.post("/:postId/like", requireAuth, async (req: Request, res: Response) => {
    const rawId = String(req.params.postId);
    const userId = req.auth!.userId;

    try {
      const db = await getDb();
      const match = findPostAndKey(db, rawId);
      const post = match?.post;
      const postId = match?.key || rawId;

      if (!post) {
        return res.status(404).json({ error: "Post not found" });
      }

      const likeKey = `${userId || 'guest'}_${postId}`;
      let isLiked = false;

      if (db.likes[likeKey]) {
        delete db.likes[likeKey];
        post.likesCount = Math.max(0, post.likesCount - 1);
      } else {
        db.likes[likeKey] = true;
        post.likesCount += 1;
        isLiked = true;
      }

      await setPostLikeInDb(userId || 'guest', postId, isLiked, post.likesCount);

      // Realtime broadcast instantly
      io.emit("post_stats_updated", { postId: rawId, likes: post.likesCount, isLiked });
      io.emit("post_stats_updated", { postId, likes: post.likesCount, isLiked });

      res.json({ isLiked, likesCount: post.likesCount });
    } catch (err) {
      res.status(500).json({ error: "Failed to process like" });
    }
  });

  // Get Comments for a Post
  router.get("/:postId/comments", async (req: Request, res: Response) => {
    try {
      const rawId = String(req.params.postId);
      const db = await getDb();
      const match = findPostAndKey(db, rawId);
      const postId = match?.key || rawId;

      const comments = db.comments[postId] || db.comments[rawId] || [];
      res.json(comments);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch comments" });
    }
  });

  // Add Comment to Post
  router.post("/:postId/comment", requireAuth, async (req: Request, res: Response) => {
    const rawId = String(req.params.postId);
    const { user, avatar, text } = req.body;

    try {
      const db = await getDb();
      const match = findPostAndKey(db, rawId);
      const post = match?.post;
      const postId = match?.key || rawId;

      if (!post) {
        return res.status(404).json({ error: "Post not found" });
      }

      if (!db.comments[postId]) db.comments[postId] = [];

      const newComment: PostComment = {
        id: `c_${Date.now()}`,
        postId,
        user: typeof user === "string" ? user : "@guest",
        avatar: typeof avatar === "string" ? avatar : "🐾",
        text: typeof text === "string" ? text : "Awesome!",
        createdAt: new Date().toISOString()
      };

      db.comments[postId].push(newComment);
      if (postId !== rawId) {
        if (!db.comments[rawId]) db.comments[rawId] = [];
        db.comments[rawId].push(newComment);
      }
      post.commentsCount += 1;
      await upsertCommentInDb(newComment, post.commentsCount);

      // Realtime broadcast instantly to both rawId and canonical key
      io.emit("new_comment", { postId: rawId, comment: newComment, totalComments: post.commentsCount });
      io.emit("new_comment", { postId, comment: newComment, totalComments: post.commentsCount });

      res.json({ success: true, comment: newComment, totalComments: post.commentsCount });
    } catch (err) {
      res.status(500).json({ error: "Failed to add comment" });
    }
  });

  // Share Post
  router.post("/:postId/share", async (req: Request, res: Response) => {
    const rawId = String(req.params.postId);
    try {
      const db = await getDb();
      const match = findPostAndKey(db, rawId);
      let post = match?.post;
      let postId = match?.key || rawId;

      if (post) {
        post.sharesCount += 1;
        await incrementPostShareInDb(postId, post.sharesCount);
        io.emit("post_shared", { postId: rawId, shares: post.sharesCount });
        io.emit("post_shared", { postId, shares: post.sharesCount });
        res.json({ success: true, sharesCount: post.sharesCount });
      } else {
        res.json({ success: true, sharesCount: 1 });
      }
    } catch (err) {
      res.status(500).json({ error: "Failed to share post" });
    }
  });

  // Delete Post
  router.delete("/:postId", requireAuth, async (req: Request, res: Response) => {
    const rawId = String(req.params.postId);
    try {
      const db = await getDb();
      const match = findPostAndKey(db, rawId);
      const post = match?.post;
      const postId = match?.key || rawId;

      if (post && !req.auth!.isAdmin) {
        const ownerAnimal = post.animalId ? db.animals?.[post.animalId] : undefined;
        const isOwner =
          post.animalId === req.auth!.userId ||
          ownerAnimal?.handlerId === req.auth!.userId;
        if (!isOwner) {
          return res.status(403).json({ error: "Not authorized to delete this post" });
        }
      }

      delete db.posts[postId];
      delete db.posts[rawId];
      delete db.comments[postId];
      delete db.comments[rawId];

      // Realtime broadcast deletion
      io.emit("post_deleted", { postId: rawId });
      io.emit("post_deleted", { postId });

      await deleteRowFromDb("posts", postId);
      res.json({ success: true, message: "Post deleted successfully" });
    } catch (err) {
      res.status(500).json({ error: "Failed to delete post" });
    }
  });

  return router;
}
