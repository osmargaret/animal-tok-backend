import { v2 as cloudinary, UploadApiResponse } from "cloudinary";

const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME?.trim() || "";
const CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY?.trim() || "";
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET?.trim() || "";

export const isCloudinaryConfigured = Boolean(
  CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET
);

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true,
  });
} else {
  console.warn("⚠️ Cloudinary credentials are not fully set in environment variables.");
}

/**
 * Upload a file Buffer directly to Cloudinary using upload_stream
 */
export function uploadBufferToCloudinary(
  buffer: Buffer,
  folder = "animaltok",
  resourceType: "auto" | "image" | "video" | "raw" = "auto",
  publicId?: string
): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: resourceType,
        ...(publicId ? { public_id: publicId } : {}),
      },
      (error, result) => {
        if (error || !result) {
          return reject(error || new Error("Cloudinary upload failed with empty result"));
        }
        resolve(result);
      }
    );

    uploadStream.end(buffer);
  });
}

/**
 * Upload a base64 string or remote URL directly to Cloudinary
 */
export async function uploadUrlOrBase64ToCloudinary(
  source: string,
  folder = "animaltok",
  resourceType: "auto" | "image" | "video" | "raw" = "auto",
  publicId?: string
): Promise<UploadApiResponse> {
  return await cloudinary.uploader.upload(source, {
    folder,
    resource_type: resourceType,
    ...(publicId ? { public_id: publicId } : {}),
  });
}

export { cloudinary };
