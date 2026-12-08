export interface User {
  id: string;
  name: string;
  username: string;
  email: string;
  passwordHash?: string;
  avatar: string;
  bio?: string;
  role: 'user' | 'business' | 'admin' | 'vet';
  accountType?: 'handler' | 'vet' | 'business';
  businessName?: string;
  clinicName?: string;
  specialization?: string;
  status?: 'active' | 'suspended' | 'banned';
  subscriptionPlan: 'free' | 'basic' | 'enterprise';
  animals: string[]; // Animal IDs
  pushToken?: string;
  tokenBalance?: number;
  createdAt: string;
}

export interface AnimalProfile {
  id: string;
  name: string;
  username: string;
  avatar: string;
  coverImage?: string;
  breed: string;
  age: string;
  location: string;
  bio: string;
  handlerId: string;
  handlerName: string;
  followersCount: number;
  followingCount: number;
  photos: string[];
  isVerified?: boolean;
  createdAt: string;
}

export interface PostComment {
  id: string;
  postId: string;
  user: string;
  avatar: string;
  text: string;
  createdAt: string;
}

export interface Post {
  id: string;
  animalId: string;
  animalName: string;
  animalAvatar: string;
  animalUsername: string;
  videoUrl?: string;
  imageUrl?: string;
  caption: string;
  likesCount: number;
  commentsCount: number;
  sharesCount: number;
  tags: string[];
  audioUrl?: string;
  audioName?: string;
  filterId?: string;
  filterName?: string;
  filterColor?: string;
  filterOpacity?: number;
  filterCss?: string;
  isSuspended?: boolean;
  suspensionReason?: string;
  suspendedAt?: string;
  createdAt: string;
}

export interface Product {
  id: string;
  title: string;
  price: number;
  currency: string;
  category: string;
  image: string;
  rating: number;
  reviewsCount: number;
  description: string;
  sellerId: string;
  sellerName: string;
  sellerAvatar: string;
  inStock: boolean;
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  tags: string[];
}

export interface Service {
  id: string;
  title: string;
  providerId?: string;
  providerName: string;
  providerAvatar: string;
  category: string;
  rating: number;
  reviewsCount: number;
  price: string;
  image: string;
  description: string;
  location: string;
  contactEmail: string;
  approvalStatus?: 'pending' | 'approved' | 'rejected';
}

export interface EventItem {
  id: string;
  title: string;
  date: string;
  time: string;
  location: string;
  image: string;
  attendeesCount: number;
  category: string;
  petType?: string;
  description: string;
  organizerId?: string;
  organizerName: string;
  isAttending?: boolean;
  // Escrow & Paid Event fields
  isPaid?: boolean;
  ticketPrice?: number | string;
  currency?: string;
  capacity?: number;
  ticketsSold?: number;
  escrowStatus?: "active" | "held" | "released" | "refunded";
  status?: "upcoming" | "completed" | "cancelled";
}

export interface NotificationItem {
  id: string;
  userId: string;
  type: 'like' | 'comment' | 'follow' | 'event' | 'message' | 'system';
  title: string;
  message: string;
  timestamp: string;
  read: boolean;
  threadId?: string;
}

export interface MessageItem {
  id: string;
  threadId: string;
  senderId: string;
  recipientId?: string;
  recipientName?: string;
  recipientAvatar?: string;
  senderName: string;
  senderAvatar: string;
  text: string;
  timestamp: string;
}

export interface ReportItem {
  id: string;
  targetType: 'post' | 'comment' | 'user' | 'profile' | 'product';
  targetId: string;
  targetTitle: string;
  reason: string;
  reporterName: string;
  status: 'pending' | 'resolved' | 'dismissed';
  createdAt: string;
}

export interface AuditLog {
  id: string;
  adminName: string;
  action: string;
  details: string;
  timestamp: string;
}

export interface SavedPaymentCard {
  id: string;
  userId: string;
  email: string;
  countryCode: string;
  currency: 'NGN' | 'USD';
  authorizationCode: string;
  cardType: string;
  last4: string;
  expMonth: string;
  expYear: string;
  bank?: string;
  reference: string;
  isDefault: boolean;
  createdAt: string;
}

export interface AdChargeRecord {
  id: string;
  adId: string;
  userId: string;
  amount: number;
  currency: 'NGN' | 'USD';
  reference?: string;
  status: 'success' | 'failed';
  reason: string;
  createdAt: string;
}

export interface AdCampaign {
  id: string;
  ownerId?: string;
  title: string;
  advertiserName: string;
  advertiserAvatar: string;
  adType: 'video' | 'image' | 'audio';
  mediaUrl: string;
  caption: string;
  category: string;
  sponsorBadge: string;
  ctaText: string;
  ctaUrl: string;
  ctaPrice?: string;
  ctaAction?: 'like' | 'watch' | 'follow' | 'attend' | 'book' | 'order' | 'message' | 'visit_link';
  status: 'active' | 'paused' | 'completed';
  targetType: 'external' | 'post' | 'product' | 'event' | 'service' | 'profile' | 'sound';
  targetId?: string;
  targetReach?: number;
  locationPreference?: string;
  petHandlerPreference?: string[];
  tokensSpent?: number;
  billingModel?: 'click' | 'view' | 'impression';
  currency?: 'NGN' | 'USD';
  countryCode?: string;
  unitRate?: number;
  budgetCap?: number;
  spentAmount?: number;
  pendingCharge?: number;
  totalBilled?: number;
  chargeThreshold?: number;
  placements?: ('feed' | 'explore')[];
  billingStatus?: 'ok' | 'payment_failed' | 'completed';
  paymentMethodId?: string;
  impressions: number;
  views?: number;
  clicks: number;
  createdAt: string;
}

export interface PromotedSound {
  id: string;
  title: string;
  artist: string;
  duration: string;
  category: 'Trending' | 'Promoted' | 'Sports' | 'Relaxing' | 'Funny';
  isPromoted: boolean;
  sponsorBadge?: string;
  coverUrl: string;
  previewUrl: string;
  usageCount: string;
  externalUrl?: string;
  status: 'active' | 'archived';
  createdAt: string;
}

export interface DatabaseSchema {
  users: Record<string, User>;
  animals: Record<string, AnimalProfile>;
  follows: Record<string, boolean>; // key: `${userId}_${animalId}`
  posts: Record<string, Post>;
  likes: Record<string, boolean>; // key: `${userId}_${postId}`
  comments: Record<string, PostComment[]>; // key: postId
  products: Record<string, Product>;
  services: Record<string, Service>;
  events: Record<string, EventItem>;
  notifications: Record<string, NotificationItem[]>; // key: userId
  messages: Record<string, MessageItem[]>; // key: threadId
  threadMeta?: Record<string, { recipientId?: string; recipientName?: string; recipientAvatar?: string; title?: string }>;
  reports?: Record<string, ReportItem>;
  auditLogs?: AuditLog[];
  ads?: Record<string, AdCampaign>;
  sounds?: Record<string, PromotedSound>;
}
