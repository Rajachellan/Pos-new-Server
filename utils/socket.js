const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const Branch = require("../model/branchSchema");
const { isOriginAllowed } = require("../middleware/securityMiddleware");
const { appCache } = require("./cache");

let io = null;

function getJwtSecret() {
  const secret = process.env.JWT_SECRET_KEY;
  if (secret && secret.trim()) return secret.trim();
  if (process.env.NODE_ENV === "production") {
    throw new Error("FATAL: JWT_SECRET_KEY must be set in production");
  }
  return "antigravity_pos_jwt_secret_key_2025";
}

function initSocket(server) {
  io = new Server(server, {
    cors: {
      origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
          return callback(null, true);
        }
        return callback(new Error("Not allowed by CORS"));
      },
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
      credentials: true,
    },
    pingTimeout: 60000,
    pingInterval: 25000,
  });

  // Strict JWT Authentication Middleware on EVERY Socket.IO connection
  io.use((socket, next) => {
    try {
      const authToken =
        socket.handshake?.auth?.token ||
        (typeof socket.handshake?.headers?.authorization === "string" &&
        socket.handshake.headers.authorization.startsWith("Bearer ")
          ? socket.handshake.headers.authorization.slice(7).trim()
          : null);

      if (!authToken) {
        return next(new Error("UNAUTHORIZED"));
      }

      const decoded = jwt.verify(authToken, getJwtSecret());
      socket.data.user = {
        userId: String(decoded.userId || ""),
        systemRole: decoded.systemRole || "ORGANIZATION_USER",
        organizationId: decoded.organizationId ? String(decoded.organizationId) : null,
        organizationRole: decoded.organizationRole || null,
        branchId: decoded.branchId ? String(decoded.branchId) : null,
        role: decoded.role || null,
      };
      return next();
    } catch (err) {
      if (err && err.name === "TokenExpiredError") {
        return next(new Error("TOKEN_EXPIRED"));
      }
      return next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", (socket) => {
    const user = socket.data.user || {};
    const orgId = user.organizationId;

    // Automatically place socket in its own tenant room (never global!)
    if (user.systemRole === "SUPER_ADMIN") {
      socket.join("role:super_admin");
    } else if (orgId) {
      socket.join(`org:${orgId}`);
    }

    // Join branch-specific room after verifying tenant & branch ownership
    socket.on("join_branch", async ({ branchId } = {}) => {
      try {
        const isSuperAdmin = user.systemRole === "SUPER_ADMIN";
        const isOwnerOrAdmin =
          user.organizationRole === "OWNER" ||
          user.organizationRole === "ADMIN" ||
          user.role === "Admin";
        const isManager =
          user.organizationRole === "MANAGER" || user.role === "Manager";

        // Staff locked to their assigned branch cannot spy on other branches
        if (!isSuperAdmin && !isOwnerOrAdmin && !isManager && user.branchId) {
          const ownRoom = `branch:${user.branchId}`;
          socket.join(ownRoom);
          socket.emit("branch_joined", { branchId: user.branchId, room: ownRoom });
          return;
        }

        if (branchId && branchId !== "ALL" && branchId !== "all") {
          // Verify branch belongs to this user's organization
          if (!isSuperAdmin && orgId) {
            const branchDoc = await Branch.findOne({
              _id: branchId,
              organization: orgId,
            })
              .select("_id")
              .lean();
            if (!branchDoc) {
              socket.emit("branch_join_denied", { message: "Branch access denied" });
              return;
            }
          }
          const room = `branch:${String(branchId)}`;
          socket.join(room);
          socket.emit("branch_joined", { branchId: String(branchId), room });
        } else if (orgId) {
          const orgAllRoom = `org:${orgId}:all`;
          socket.join(orgAllRoom);
          socket.emit("branch_joined", { branchId: "ALL", room: orgAllRoom });
        } else if (isSuperAdmin) {
          socket.join("role:super_admin");
          socket.emit("branch_joined", { branchId: "ALL", room: "role:super_admin" });
        }
      } catch {
        socket.emit("branch_join_denied", { message: "Invalid branch room" });
      }
    });

    socket.on("leave_branch", ({ branchId } = {}) => {
      if (branchId && branchId !== "ALL" && branchId !== "all") {
        socket.leave(`branch:${String(branchId)}`);
      } else if (orgId) {
        socket.leave(`org:${orgId}:all`);
      }
    });

    socket.on("disconnect", () => {});
  });

  return io;
}

function getIO() {
  if (!io) {
    console.warn("[Socket.io] io instance not initialized yet!");
  }
  return io;
}

/**
 * Tenant-Isolated Broadcast:
 * Emits ONLY to authorized branch/organization rooms (NEVER global io.emit!).
 */
function emitToBranch(branchId, event, data, organizationId = null) {
  if (!io) return;

  const targetRooms = new Set();
  if (branchId) {
    targetRooms.add(`branch:${String(branchId)}`);
  }

  let orgId =
    organizationId ||
    (data && data.organizationId ? String(data.organizationId) : null) ||
    (data && data.organization ? String(data.organization) : null);

  if (!orgId && branchId) {
    const cachedBranch = appCache.get(`branch_doc:${String(branchId)}`);
    if (cachedBranch && cachedBranch.organization) {
      orgId = String(cachedBranch.organization);
    }
  }

  if (orgId) {
    targetRooms.add(`org:${orgId}`);
    targetRooms.add(`org:${orgId}:all`);
  }

  targetRooms.add("role:super_admin");

  let emitter = io;
  for (const room of targetRooms) {
    emitter = emitter.to(room);
  }
  emitter.emit(event, data);
}

module.exports = {
  initSocket,
  getIO,
  emitToBranch,
};
