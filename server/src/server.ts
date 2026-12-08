import dotenv from "dotenv";
dotenv.config();

import cluster from "cluster";
import os from "os";
import type { Server } from "http";
import app from "./app";
import connectDB, { initDB } from "./config/db";
import redisClient from "./config/redis";

const PORT = Number(process.env.PORT) || 5000;

if (cluster.isPrimary) {
  const numCPUs = os.cpus().length;
  console.log(`Primary ${process.pid} starting ${numCPUs} worker(s)...`);

  // Initialize database tables once from the primary process before forking workers
  connectDB
    .connect()
    .then(async (client) => {
      client.release();
      console.log("DB connected (primary)!");
      await initDB();

      for (let i = 0; i < numCPUs; i++) {
        cluster.fork();
      }
    })
    .catch((err: Error) => {
      console.error("DB CONNECTION ERROR (primary):", err);
      process.exit(1);
    });

  cluster.on("exit", (worker, code, signal) => {
    console.error(
      `Worker ${worker.process.pid} died (code=${code}, signal=${signal}). Restarting...`,
    );
    cluster.fork();
  });
} else {
  let httpServer: Server | null = null;
  let workerInstance: { close: () => Promise<void> } | null = null;

  connectDB
    .connect()
    .then(async (client) => {
      client.release();
      console.log(`Worker ${cluster.worker?.id} (PID ${process.pid}) DB connected!`);

      // Start the BullMQ resume worker only in the first cluster worker
      // to avoid duplicate processing overhead across cluster forks
      if (cluster.worker?.id === 1) {
        const { resumeWorker } = await import("./workers/resume.worker");
        workerInstance = resumeWorker;
        console.log("[ResumeWorker] Started in worker 1");
      }

      httpServer = app.listen(PORT, () => {
        console.log(`Worker ${cluster.worker?.id} listening on port ${PORT}`);
      });
    })
    .catch((err: Error) => {
      console.error(`Worker ${cluster.worker?.id} DB CONNECTION ERROR:`, err);
      process.exit(1);
    });

  const shutdown = async (signal: string) => {
    console.log(`Worker ${cluster.worker?.id} received ${signal}. Shutting down gracefully...`);
    try {
      if (httpServer) {
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      if (workerInstance) {
        await workerInstance.close();
      }
      await connectDB.end();
      await redisClient.quit();
      process.exit(0);
    } catch (err) {
      console.error("Error during graceful shutdown:", err);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
