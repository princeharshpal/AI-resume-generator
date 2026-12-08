import { Worker } from "bullmq";
import { bullmqConnection } from "../config/bullmq";
import pool from "../config/db";
import cloudinary from "../config/cloudinary";

const uploadPdfToCloudinary = (
  buffer: Buffer,
  folder: string,
  publicId: string,
): Promise<{ secure_url: string; public_id: string }> => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        public_id: publicId,
        resource_type: "raw",
        format: "pdf",
      },
      (error, result) => {
        if (error || !result) {
          return reject(error || new Error("Cloudinary upload failed"));
        }
        resolve({
          secure_url: result.secure_url,
          public_id: result.public_id,
        });
      },
    );

    const chunkSize = 64 * 1024;
    for (let i = 0; i < buffer.length; i += chunkSize) {
      uploadStream.write(buffer.subarray(i, i + chunkSize));
    }
    uploadStream.end();
  });
};

const resumeWorker = new Worker(
  "resume-upload",
  async (job) => {
    const {
      pdfBase64,
      folder,
      publicId,
      userId,
      job_title,
      company_name,
      job_description,
      match_score,
      matching_skills,
      missing_skills,
      added_skills,
      resume_content,
    } = job.data;

    const pdfBuffer = Buffer.from(pdfBase64, "base64");

    const uploadResult = await uploadPdfToCloudinary(
      pdfBuffer,
      folder,
      publicId,
    );

    const insertQuery = `
      INSERT INTO resumes (
        user_id, job_title, company_name, job_description, match_score,
        matching_skills, missing_skills, added_skills, resume_content,
        pdf_url, cloudinary_public_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING id;
    `;

    const dbResult = await pool.query(insertQuery, [
      userId,
      job_title,
      company_name,
      job_description,
      match_score,
      matching_skills,
      missing_skills,
      added_skills,
      JSON.stringify(resume_content),
      uploadResult.secure_url,
      uploadResult.public_id,
    ]);

    return {
      resumeId: dbResult.rows[0].id,
      pdf_url: uploadResult.secure_url,
    };
  },
  {
    connection: bullmqConnection,
  },
);

resumeWorker.on("completed", (job) => {
  console.log(`[ResumeWorker] Job ${job.id} completed.`);
});

resumeWorker.on("failed", (job, err) => {
  console.error(`[ResumeWorker] Job ${job?.id} failed:`, err.message);
});

resumeWorker.on("error", (err) => {
  console.error("[ResumeWorker] Worker error:", err);
});

export { resumeWorker };
