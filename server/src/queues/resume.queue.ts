import { Queue } from "bullmq";
import { bullmqConnection } from "../config/bullmq";

const resumeQueue = new Queue("resume-upload", {
  connection: bullmqConnection,
});

export { resumeQueue };
