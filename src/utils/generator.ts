import jwt from "jsonwebtoken";
import { config } from "../configs/envConfig";

export const generateToken = (userId: string | number, type: "access" | "refresh") => {
    const fallbackSecret = type === "access" 
        ? "2a869de490ac2e6f065b63be7c76ffd658af4fbb4feaf3c1ced1cd3959c9cfe2"
        : "812ade37d6ecfebbde7de546b9603c45a9ebb2ef174554f72a7e6d6c3d079f6a";
    const secret = (type === "access" ? config.JWT_ACCESS_SECRET : config.JWT_REFRESH_SECRET) || fallbackSecret;

    const numericUserId = typeof userId === 'number' ? userId : (parseInt(String(userId), 10) || userId);
    const expiresIn = type === "access" ? "7d" : "30d";
    return jwt.sign({ userId: numericUserId }, secret, { expiresIn });
};






export function generateRandomName() {
    const words = ["Dragon", "Phoenix", "Tiger", "Griffin", "Wolf", "Falcon", "Shadow", "Storm", "Blaze", "Raven"];
    const randomWord = words[Math.floor(Math.random() * words.length)];
    const randomNumber = Math.floor(100 + Math.random() * 900); // Generates a number between 100-999
    return randomWord + randomNumber;
}

import { Counter } from "../models/counter.model";

export const generateUniqueId = async (): Promise<number> => {
    try {
        const counterDoc = await Counter.findOneAndUpdate(
            { modelName: "user" },
            { $inc: { seq: 1 } },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );

        let candidate = counterDoc?.seq || 1000000001;
        if (candidate < 1000000001) {
            const updated = await Counter.findOneAndUpdate(
                { modelName: "user" },
                { $set: { seq: 1000000001 } },
                { new: true, upsert: true }
            );
            candidate = updated?.seq || 1000000001;
        }

        // Guard against Counter falling behind manual/custom numeric IDs in MongoDB.
        try {
            const { User } = await import("../models/user.model");
            for (let attempt = 0; attempt < 5; attempt++) {
                const collision = await User.exists({ userId: candidate });
                if (!collision) {
                    return candidate;
                }
                const maxDoc = await User.findOne({ userId: { $type: "number" } })
                    .sort({ userId: -1 })
                    .select("userId")
                    .lean();
                const baseSeq = Math.max(Number(maxDoc?.userId || 0), candidate, 1000000000) + 1;
                const bumped = await Counter.findOneAndUpdate(
                    { modelName: "user" },
                    { $max: { seq: baseSeq } },
                    { new: true, upsert: true }
                );
                candidate = bumped?.seq && bumped.seq >= baseSeq ? bumped.seq : baseSeq;
            }
        } catch {
            // Fall through to candidate if User model cannot be queried in unit-test mocks.
        }

        return candidate;
    } catch (error) {
        console.error("Error generating 10-digit sequential userId:", error);
        return Math.floor(1000000000 + Math.random() * 9000000000);
    }
};