import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { storageConformance } from '../src/conformance.js';
import { mongoAdapter } from '../src/mongodb.js';

// Uses MONGO_URL when set, otherwise starts a throwaway mongod (downloaded once by mongodb-memory-server).
let server: MongoMemoryServer | undefined;
let client: MongoClient;
let n = 0;

beforeAll(async () => {
  let url = process.env.MONGO_URL;
  if (!url) {
    server = await MongoMemoryServer.create();
    url = server.getUri();
  }
  client = await MongoClient.connect(url);
});

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

describe('mongodb adapter conformance', () => {
  for (const c of storageConformance(async () => {
    const storage = mongoAdapter({ db: client.db(`cbms_test_${process.pid}_${n++}`) });
    await storage.ensureIndexes();
    return storage;
  })) {
    it(c.name, c.run);
  }
});
