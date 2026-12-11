import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface StorageConfig {
  endpoint: string;
  /** Endpoint clients use for presigned URLs, if different from the server's (e.g. behind a proxy). */
  publicEndpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  presignSeconds: number;
}

export interface ObjectStore {
  readonly presignSeconds: number;
  ensureBucket(): Promise<void>;
  presignPut(key: string, contentType: string): Promise<string>;
  presignGet(key: string, downloadName: string): Promise<string>;
  head(key: string): Promise<{ size: number; contentType: string | undefined } | null>;
  remove(key: string): Promise<void>;
}

export function storageConfigFromEnv(env: NodeJS.ProcessEnv): StorageConfig | null {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET) return null;
  return {
    endpoint: env.S3_ENDPOINT,
    publicEndpoint: env.S3_PUBLIC_ENDPOINT || undefined,
    region: env.S3_REGION ?? 'us-east-1',
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
    forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
    presignSeconds: Number(env.S3_PRESIGN_SECONDS ?? 900),
  };
}

/** S3-compatible store (AWS S3, SeaweedFS, MinIO, Garage...). Bytes never pass through the API. */
export function createObjectStore(cfg: StorageConfig): ObjectStore {
  const client = (endpoint: string) =>
    new S3Client({
      endpoint,
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      // Otherwise the SDK bakes a checksum of an empty body into presigned PUT URLs and the real upload fails.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  const s3 = client(cfg.endpoint);
  const signer = cfg.publicEndpoint ? client(cfg.publicEndpoint) : s3;
  const Bucket = cfg.bucket;

  return {
    presignSeconds: cfg.presignSeconds,
    async ensureBucket() {
      try {
        await s3.send(new HeadBucketCommand({ Bucket }));
      } catch {
        await s3.send(new CreateBucketCommand({ Bucket }));
      }
    },
    presignPut: (Key, ContentType) => getSignedUrl(signer, new PutObjectCommand({ Bucket, Key, ContentType }), { expiresIn: cfg.presignSeconds }),
    presignGet: (Key, name) =>
      getSignedUrl(
        signer,
        new GetObjectCommand({ Bucket, Key, ResponseContentDisposition: `attachment; filename="${name.replace(/["\\\r\n]/g, '_')}"` }),
        { expiresIn: cfg.presignSeconds },
      ),
    async head(Key) {
      try {
        const r = await s3.send(new HeadObjectCommand({ Bucket, Key }));
        return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType };
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404 || (err as Error).name === 'NotFound') return null;
        throw err;
      }
    },
    async remove(Key) {
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    },
  };
}
