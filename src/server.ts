import { WebSocketServer, WebSocket } from "ws";

// Types for WebSocket messages
interface BaseMessage {
  type: string;
  data?: unknown;
}

interface CreateRoomMessage extends BaseMessage {
  type: "create_room";
}

interface JoinRoomMessage extends BaseMessage {
  type: "join_room";
  data: { roomCode: string };
}

interface ReconnectMessage extends BaseMessage {
  type: "reconnect";
  data: { roomCode: string; clientType: "host" | "phone" };
}

type IncomingMessage = CreateRoomMessage | JoinRoomMessage | ReconnectMessage | BaseMessage;

// Room structure
interface Room {
  code: string;
  host: WebSocket | null;
  player: WebSocket | null;
  createdAt: number;
}

// Map to store active rooms
const rooms = new Map<string, Room>();

// Characters for room codes (avoiding ambiguous characters: 0/O, 1/I/L)
const ROOM_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 4;

// Generate a unique 4-character room code
function generateRoomCode(): string {
  let code: string;
  let attempts = 0;
  const maxAttempts = 100;

  do {
    code = "";
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_CODE_CHARS.charAt(
        Math.floor(Math.random() * ROOM_CODE_CHARS.length)
      );
    }
    attempts++;
  } while (rooms.has(code) && attempts < maxAttempts);

  if (attempts >= maxAttempts) {
    throw new Error("Failed to generate unique room code");
  }

  return code;
}

// Send a message to a WebSocket client
function sendMessage(ws: WebSocket, type: string, data?: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, data }));
  }
}

// Clean up a room when host disconnects
function cleanupRoom(roomCode: string): void {
  const room = rooms.get(roomCode);
  if (room) {
    // Notify player if connected
    if (room.player && room.player.readyState === WebSocket.OPEN) {
      sendMessage(room.player, "room_closed", {
        message: "Host disconnected",
      });
    }
    rooms.delete(roomCode);
    console.log(`Room ${roomCode} cleaned up`);
  }
}

// Handle messages from host (game screen)
function handleHostMessage(
  ws: WebSocket,
  message: IncomingMessage,
  roomCode: string
): void {
  const room = rooms.get(roomCode);
  if (!room) return;

  // Forward message to player if connected
  if (room.player && room.player.readyState === WebSocket.OPEN) {
    room.player.send(JSON.stringify(message));
  }
}

// Handle messages from player (controller)
function handlePlayerMessage(
  ws: WebSocket,
  message: IncomingMessage,
  roomCode: string
): void {
  const room = rooms.get(roomCode);
  if (!room) return;

  // Forward message to host if connected
  if (room.host && room.host.readyState === WebSocket.OPEN) {
    room.host.send(JSON.stringify(message));
  }
}

// Create WebSocket server
const PORT = parseInt(process.env.PORT || "3000", 10);
const wss = new WebSocketServer({ port: PORT });

console.log(`WebSocket server started on port ${PORT}`);

// Store room code associated with each WebSocket connection
const clientRooms = new WeakMap<WebSocket, { roomCode: string; isHost: boolean }>();

wss.on("connection", (ws: WebSocket) => {
  console.log("New client connected");

  ws.on("message", (rawMessage: Buffer) => {
    let message: IncomingMessage;
    try {
      message = JSON.parse(rawMessage.toString()) as IncomingMessage;
    } catch {
      sendMessage(ws, "error", { message: "Invalid JSON" });
      return;
    }

    const clientInfo = clientRooms.get(ws);

    switch (message.type) {
      case "create_room": {
        // Game screen creates a new room
        const roomCode = generateRoomCode();
        const room: Room = {
          code: roomCode,
          host: ws,
          player: null,
          createdAt: Date.now(),
        };
        rooms.set(roomCode, room);
        clientRooms.set(ws, { roomCode, isHost: true });
        sendMessage(ws, "room_created", { roomCode });
        console.log(`Room ${roomCode} created`);
        break;
      }

      case "join_room": {
        // Controller joins an existing room
        const joinData = message.data as { roomCode: string };
        const roomCode = joinData?.roomCode?.toUpperCase();

        if (!roomCode) {
          sendMessage(ws, "error", { message: "Room code required" });
          return;
        }

        const room = rooms.get(roomCode);
        if (!room) {
          sendMessage(ws, "error", { message: "Room not found" });
          return;
        }

        if (room.player && room.player.readyState === WebSocket.OPEN) {
          sendMessage(ws, "error", { message: "Room already has a player" });
          return;
        }

        room.player = ws;
        clientRooms.set(ws, { roomCode, isHost: false });
        sendMessage(ws, "room_joined", { roomCode });

        // Notify host that player joined
        if (room.host && room.host.readyState === WebSocket.OPEN) {
          sendMessage(room.host, "player_joined", {});
        }

        console.log(`Player joined room ${roomCode}`);
        break;
      }

      case "reconnect": {
        // Handle reconnection
        const reconnectData = message.data as {
          roomCode: string;
          clientType: "host" | "phone";
        };
        const roomCode = reconnectData?.roomCode?.toUpperCase();
        const clientType = reconnectData?.clientType;

        if (!roomCode) {
          sendMessage(ws, "error", { message: "Room code required" });
          return;
        }

        const room = rooms.get(roomCode);
        if (!room) {
          sendMessage(ws, "error", {
            message: "Room not found or expired",
          });
          return;
        }

        if (clientType === "host") {
          room.host = ws;
          clientRooms.set(ws, { roomCode, isHost: true });
          sendMessage(ws, "reconnected", { roomCode });

          // Notify player of host reconnection
          if (room.player && room.player.readyState === WebSocket.OPEN) {
            sendMessage(room.player, "peer_reconnected", {});
          }
        } else {
          room.player = ws;
          clientRooms.set(ws, { roomCode, isHost: false });
          sendMessage(ws, "reconnected", { roomCode });

          // Notify host of player reconnection
          if (room.host && room.host.readyState === WebSocket.OPEN) {
            sendMessage(room.host, "peer_reconnected", {});
          }
        }

        console.log(`${clientType} reconnected to room ${roomCode}`);
        break;
      }

      default: {
        // Forward any other messages between host and player
        if (clientInfo) {
          if (clientInfo.isHost) {
            handleHostMessage(ws, message, clientInfo.roomCode);
          } else {
            handlePlayerMessage(ws, message, clientInfo.roomCode);
          }
        }
        break;
      }
    }
  });

  ws.on("close", () => {
    const clientInfo = clientRooms.get(ws);
    if (clientInfo) {
      const room = rooms.get(clientInfo.roomCode);
      if (room) {
        if (clientInfo.isHost) {
          // Host disconnected - clean up the room
          cleanupRoom(clientInfo.roomCode);
        } else {
          // Player disconnected - notify host but keep room
          room.player = null;
          if (room.host && room.host.readyState === WebSocket.OPEN) {
            sendMessage(room.host, "player_disconnected", {});
          }
          console.log(`Player disconnected from room ${clientInfo.roomCode}`);
        }
      }
    }
    console.log("Client disconnected");
  });

  ws.on("error", (error) => {
    console.error("WebSocket error:", error);
  });
});

// Periodic cleanup of stale rooms (rooms older than 1 hour with no activity)
const ROOM_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    const hasActiveHost =
      room.host && room.host.readyState === WebSocket.OPEN;
    const hasActivePlayer =
      room.player && room.player.readyState === WebSocket.OPEN;

    // Clean up rooms that are too old and have no active connections
    if (!hasActiveHost && !hasActivePlayer && now - room.createdAt > ROOM_TIMEOUT_MS) {
      rooms.delete(code);
      console.log(`Stale room ${code} cleaned up`);
    }
  }
}, 5 * 60 * 1000); // Check every 5 minutes
