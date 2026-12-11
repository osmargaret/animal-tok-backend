import { Router, Request, Response } from "express";
import { getDb, upsertProductInDb, upsertServiceInDb } from "../db";
import { Product, Service } from "../types";
import { uploadUrlOrBase64ToCloudinary } from "../lib/cloudinary";
import { requireAuth } from "../middleware/auth";

export const marketplaceRouter = Router();

// Get Products (supports ?sellerId=...)
marketplaceRouter.get("/products", async (req: Request, res: Response) => {
  try {
    const { sellerId } = req.query;
    const db = await getDb();
    let list = Object.values(db.products).filter(
      (item) => item.approvalStatus !== "pending" && item.approvalStatus !== "rejected"
    );
    if (sellerId) {
      list = list.filter((p) => p.sellerId === sellerId);
    }
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch products" });
  }
});

// Get Product by ID
marketplaceRouter.get("/products/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const product = db.products[id];
    if (!product) return res.status(404).json({ error: "Product not found" });

    res.json(product);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch product" });
  }
});

// Add new Product (for handlers / business users)
marketplaceRouter.post("/products", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    let { title, price, category, image, description, sellerId, currency } = req.body;
    const authUserId = req.auth!.userId;
    const db = await getDb();

    let resolvedSellerId = authUserId;
    if (sellerId && (sellerId === authUserId || db.animals?.[sellerId]?.handlerId === authUserId)) {
      resolvedSellerId = sellerId;
    }

    // If image is base64, upload to Cloudinary
    if (image && image.startsWith("data:")) {
      try {
        const up = await uploadUrlOrBase64ToCloudinary(image, "animaltok/products", "image");
        image = up.secure_url;
      } catch (err) {
        console.warn("Cloudinary product image upload error:", err);
      }
    }

    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      return res.status(400).json({ error: "A price greater than 0 is required." });
    }

    const user = db.users[authUserId];

    const productId = `prod_${Date.now()}`;
    const newProduct: Product = {
      id: productId,
      title: title || "New Pet Item",
      price: numericPrice,
      currency: currency === "₦" || currency === "NGN" ? "₦" : "$",
      category: category || "General",
      image: image || "https://images.unsplash.com/photo-1545249390-6bdfa286032f?w=500&auto=format&fit=crop&q=80",
      rating: 5.0,
      reviewsCount: 1,
      description: description || "Quality item for your pet.",
      sellerId: resolvedSellerId,
      sellerName: user ? (user.businessName || user.clinicName || user.name) : "Verified Seller",
      sellerAvatar: user ? user.avatar : "🐾",
      inStock: true,
      tags: [category || "PetCare"],
      approvalStatus: "approved"
    };

    db.products[productId] = newProduct;
    await upsertProductInDb(newProduct);

    return res.status(201).json(newProduct);
  } catch (err) {
    return res.status(500).json({ error: "Failed to add product" });
  }
});

// Get Services (supports ?providerId=...)
marketplaceRouter.get("/services", async (req: Request, res: Response) => {
  try {
    const { providerId } = req.query;
    const db = await getDb();
    let list = Object.values(db.services).filter(
      (item) => item.approvalStatus !== "pending" && item.approvalStatus !== "rejected"
    );
    if (providerId) {
      list = list.filter((s) => s.providerId === providerId);
    }
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch services" });
  }
});

// Get Service by ID
marketplaceRouter.get("/services/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const service = db.services[id];
    if (!service) return res.status(404).json({ error: "Service not found" });

    res.json(service);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch service" });
  }
});

// Add new Service
marketplaceRouter.post("/services", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    let { title, price, category, image, description, providerId, location } = req.body;
    const authUserId = req.auth!.userId;
    const db = await getDb();

    if (image && image.startsWith("data:")) {
      try {
        const up = await uploadUrlOrBase64ToCloudinary(image, "animaltok/services", "image");
        image = up.secure_url;
      } catch (err) {
        console.warn("Cloudinary service image upload error:", err);
      }
    }

    const servicePrice = String(price || "").trim();
    if (!servicePrice || servicePrice === "$" || servicePrice === "₦") {
      return res.status(400).json({ error: "A price is required." });
    }

    let resolvedProviderId = authUserId;
    if (providerId && (providerId === authUserId || db.animals?.[providerId]?.handlerId === authUserId)) {
      resolvedProviderId = providerId;
    }
    const user = db.users[authUserId];
    const serviceId = `srv_${Date.now()}`;
    const newService: Service = {
      id: serviceId,
      title: title || "Pet Service",
      price: servicePrice,
      category: category || "Care",
      image: image || "https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=500&auto=format&fit=crop&q=80",
      rating: 5.0,
      reviewsCount: 1,
      description: description || "Professional pet service.",
      providerId: resolvedProviderId,
      providerName: user ? (user.clinicName || user.businessName || user.name) : "Verified Provider",
      providerAvatar: user ? user.avatar : "🐾",
      location: location || "Austin, TX",
      contactEmail: user?.email || "contact@animaltok.com",
      approvalStatus: "approved"
    };

    db.services[serviceId] = newService;
    await upsertServiceInDb(newService);

    return res.status(201).json(newService);
  } catch (err) {
    return res.status(500).json({ error: "Failed to add service" });
  }
});
