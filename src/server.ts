import dotenv from "dotenv";
dotenv.config();

import express from "express";
import http from "http";
import { Server } from "socket.io";
import cors from "cors";
import Groq from "groq-sdk";
import { pool } from "./db";


const app = express();
const allowedOrigins = [
  "http://localhost:5173",
  "https://ai-brainstorm-lilac.vercel.app/"
];

app.use(cors({
  origin: allowedOrigins,
  credentials: true
}));
app.use(express.json());


const server = http.createServer(app);

const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY
});

const boards: Record<string, any[]> = {};
const roomUsers: Record<string, any[]> = {};
const colors = ["#ef4444", "#3b82f6", "#10b981", "#f59e0b", "#8b5cf6"];


const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"]
  },
});

io.on("connection", (socket) => {
  console.log("User connected:", socket.id);

socket.on("join-room", async (roomId) => {

  socket.join(roomId);

  if (!roomUsers[roomId]) {
    roomUsers[roomId] = [];
  }

  const user = {
    id: socket.id,
    name: `User-${socket.id.slice(0,4)}`,
    color: colors[Math.floor(Math.random() * colors.length)]
  };

  roomUsers[roomId] = roomUsers[roomId].filter(u => u.id !== socket.id);
  roomUsers[roomId].push(user);

  io.to(roomId).emit("users-update", roomUsers[roomId]);

  const events = await pool.query(
    "SELECT * FROM board_events WHERE room_id=$1 ORDER BY created_at ASC",
    [roomId]
  );

  socket.emit("load-events", events.rows);

});
socket.on("add-note", async (note) => {

  try {

    await pool.query(
      "INSERT INTO notes (id, room_id, text, x, y) VALUES ($1,$2,$3,$4,$5)",
      [note.id, note.roomId, note.text, note.x, note.y]
    );

    io.to(note.roomId).emit("note-added", note);

  } catch (err) {
    console.error("DB error (add-note):", err);
  }

});

socket.on("move-note", async (note) => {

  try {

    await pool.query(
      "INSERT INTO board_events (id, room_id, type, payload) VALUES ($1,$2,$3,$4)",
      [
        crypto.randomUUID(),
        note.roomId,
        "note_moved",
        note
      ]
    );

    socket.to(note.roomId).emit("note-moved", note);

  } catch (err) {
    console.error("DB error (move-note):", err);
  }

});

  socket.on("cursor-move", (data) => {
  socket.to(data.roomId).emit("cursor-moved", data);
});

socket.on("delete-note", async (note) => {

  try {

    await pool.query(
      "DELETE FROM notes WHERE id=$1",
      [note.id]
    );

    await pool.query(
      "INSERT INTO board_events (id, room_id, type, payload) VALUES ($1,$2,$3,$4)",
      [
        crypto.randomUUID(),
        note.roomId,
        "note_deleted",
        note
      ]
    );

    io.to(note.roomId).emit("note-deleted", note);

  } catch (err) {
    console.error("DB error (delete-note):", err);
  }

});

 socket.on("disconnect", () => {

  for (const roomId in roomUsers) {

    roomUsers[roomId] = roomUsers[roomId].filter(
      (user) => user.id !== socket.id
    );
    if (roomUsers[roomId].length === 0) {
  delete roomUsers[roomId];
}
    

    io.to(roomId).emit("users-update", roomUsers[roomId]);
  }

  

  console.log("User disconnected");
});
});

app.post("/generate-ideas", async (req, res) => {
  try {

    const { topic } = req.body;

    const response = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant",
      messages: [
        {
          role: "user",
          content: `Generate 10 startup ideas about ${topic}. Return each idea on a new line.`,
        },
      ],
    });

    const text = response.choices[0].message.content || "";

    const ideas = text
      .split("\n")
      .map((i) => i.replace(/^\d+\.\s*/, "").trim())
      .filter(Boolean);

    res.json({ ideas });

  } catch (error) {
    console.error("AI error:", error);
    res.status(500).json({ error: "AI generation failed" });
  }
});

app.post("/cluster-notes", async (req, res) => {
  try {

    const { notes } = req.body;

    const text = notes.map((n: any) => n.text).join("\n");

    const response = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant",
      messages: [
        {
          role: "user",
          content: `
Group the following brainstorming ideas into categories.

Ideas:
${text}

Return format:
Category: ideas
`,
        },
      ],
    });

    const result = response.choices[0].message.content;

    res.json({ clusters: result });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Clustering failed" });
  }
});

app.post("/summarize-board", async (req, res) => {
  try {

    const { notes } = req.body;

    const text = notes.map((n: any) => n.text).join("\n");

    const response = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant",
      messages: [
        {
          role: "user",
          content: `
Summarize the following brainstorming board in 3-4 sentences.

Ideas:
${text}
`,
        },
      ],
    });

    const summary = response.choices[0].message.content;

    res.json({ summary });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Summary failed" });
  }
});

app.post("/undo", async (req, res) => {

  try {

    const { roomId } = req.body;

    const lastEvent = await pool.query(
      "SELECT id FROM board_events WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1",
      [roomId]
    );

    if (lastEvent.rows.length === 0) {
      return res.json({ success: false });
    }

    await pool.query(
      "DELETE FROM board_events WHERE id=$1",
      [lastEvent.rows[0].id]
    );

    // reload board
    const events = await pool.query(
      "SELECT * FROM board_events WHERE room_id=$1 ORDER BY created_at ASC",
      [roomId]
    );

    io.to(roomId).emit("load-events", events.rows);

    res.json({ success: true });

  } catch (err) {
    console.error("Undo error:", err);
    res.status(500).json({ error: "Undo failed" });
  }

});

app.post("/create-board", async (req, res) => {

  try {

    const { name } = req.body;

    const id = name
      .toLowerCase()
      .replace(/\s+/g, "-");

    await pool.query(
      "INSERT INTO boards (id,name) VALUES ($1,$2)",
      [id, name]
    );

    res.json({ id });

  } catch (err) {
    console.error("Create board error:", err);
    res.status(500).json({ error: "Failed to create board" });
  }

});

app.get("/boards", async (req, res) => {

  try {

    const boards = await pool.query(
      "SELECT * FROM boards ORDER BY created_at DESC"
    );

    res.json(boards.rows);

  } catch (err) {
    console.error("Fetch boards error:", err);
    res.status(500).json({ error: "Failed to fetch boards" });
  }

});

app.post("/generate-startup-plan", async (req, res) => {
  try {

    const { notes } = req.body;

    const text = notes.map((n: any) => n.text).join("\n");

    const response = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant",
      messages: [
        {
          role: "user",
          content: `
You are a startup strategist.

Using these brainstorm ideas:

${text}

Generate a startup plan with sections:

Startup Name
Problem
Solution
Target Users
Core Features
Business Model
Roadmap
`,
        },
      ],
    });

    const plan = response.choices[0].message.content;

    res.json({ plan });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Startup plan generation failed" });
  }
});

app.patch("/boards/:id", async (req, res) => {

  const { id } = req.params;
  const { name } = req.body;

  await pool.query(
    "UPDATE boards SET name=$1 WHERE id=$2",
    [name, id]
  );

  res.json({ success: true });

});

server.listen(5000, () => {
  console.log("Server running on port 5000");
});