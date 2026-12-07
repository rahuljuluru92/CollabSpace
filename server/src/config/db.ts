import mongoose from "mongoose";
import { instrumentMongo } from "../metrics";

/** Connects Mongoose and counts write commands for /metrics. */
export async function connectDb(uri: string) {
  await mongoose.connect(uri, { monitorCommands: true });
  instrumentMongo(mongoose.connection);
}
