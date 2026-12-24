import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { connectMongoDB } from '../src/config/mongodb.js';

const COLLECTION_NAME = 'tomato_connection_tests';

// Temporary schema/model scoped strictly to this connectivity test script.
const connectionTestSchema = new mongoose.Schema(
  {
    testName: { type: String, required: true },
    status: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  {
    collection: COLLECTION_NAME,
    versionKey: false,
  },
);

const ConnectionTest =
  mongoose.models.TomatoConnectionTest ||
  mongoose.model('TomatoConnectionTest', connectionTestSchema);

async function runMongoDBCrudTest() {
  if (!env.mongoUri) {
    console.error('[Test] MONGODB_URI is not set in backend/.env. Aborting test.');
    process.exitCode = 1;
    return;
  }

  let currentStep = 'connect';
  let insertOk = false;
  let retrieveOk = false;
  let verifyOk = false;
  let deleteOk = false;

  try {
    // 1. Connect to MongoDB using the shared connection helper (reuses env.mongoUri + safe diagnostics).
    console.log('[Test] Connecting to MongoDB...');
    const connected = await connectMongoDB();
    if (!connected) {
      process.exitCode = 1;
      return;
    }
    console.log('[Test] Connected to MongoDB.');

    // 2. Insert a temporary test document.
    currentStep = 'insert';
    const payload = {
      testName: 'Tomato MongoDB Connection Test',
      status: 'success',
      createdAt: new Date(),
    };

    const insertedDoc = await ConnectionTest.create(payload);
    insertOk = Boolean(insertedDoc?._id);
    if (!insertOk) {
      throw new Error('Document insertion did not return an _id.');
    }
    console.log(`[Test] Inserted document into "${COLLECTION_NAME}" (id: ${insertedDoc._id}).`);

    // 3. Retrieve the document using its ID.
    currentStep = 'retrieve';
    const retrievedDoc = await ConnectionTest.findById(insertedDoc._id).lean();
    retrieveOk = Boolean(retrievedDoc);
    if (!retrieveOk) {
      throw new Error('Could not retrieve the inserted document by ID.');
    }
    console.log(`[Test] Retrieved document by ID (id: ${retrievedDoc._id}).`);

    // 4. Verify the retrieved document matches the inserted document.
    currentStep = 'verify';
    const idMatches = String(retrievedDoc._id) === String(insertedDoc._id);
    const nameMatches = retrievedDoc.testName === payload.testName;
    const statusMatches = retrievedDoc.status === payload.status;
    const dateMatches =
      new Date(retrievedDoc.createdAt).getTime() === payload.createdAt.getTime();

    verifyOk = idMatches && nameMatches && statusMatches && dateMatches;
    if (!verifyOk) {
      throw new Error('Retrieved document does not match the inserted document.');
    }
    console.log('[Test] Verified retrieved document fields match the inserted document.');

    // 5. Delete the temporary test document after successful verification.
    currentStep = 'delete';
    const deleteResult = await ConnectionTest.deleteOne({ _id: insertedDoc._id });
    deleteOk = deleteResult.acknowledged && deleteResult.deletedCount === 1;
    if (!deleteOk) {
      throw new Error('Failed to delete the temporary test document.');
    }
    console.log(`[Test] Deleted temporary document from "${COLLECTION_NAME}" (deletedCount: 1).`);

    // Report overall success only when all operations passed.
    if (insertOk && retrieveOk && verifyOk && deleteOk) {
      console.log('[Test] SUCCESS: MongoDB insert, retrieve, verify, and delete all passed.');
    }
  } catch (error) {
    // Log only safe error metadata so credentials, hosts, or connection strings are never exposed.
    const errorCode = error.code ? ` (code: ${error.code})` : '';
    console.error(`[Test] FAILED during "${currentStep}": ${error.name}${errorCode}`);
    process.exitCode = 1;
  } finally {
    // Always close the MongoDB connection, even if an error occurred.
    if (mongoose.connection.readyState !== 0) {
      try {
        await mongoose.disconnect();
        console.log('[Test] Disconnected from MongoDB.');
      } catch (disconnectError) {
        console.error(`[Test] Error while disconnecting: ${disconnectError.name}`);
        process.exitCode = 1;
      }
    }
  }
}

runMongoDBCrudTest();
