// Package storage is the S3-compatible attachment store (src/attachments/storage.ts). Bytes never pass through
// the API: clients upload and download with presigned URLs.
package storage

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"

	"github.com/willgoodson/fieldline/internal/config"
)

// Store is an S3 bucket.
type Store struct {
	cfg    config.Storage
	s3     *s3.Client
	signer *s3.PresignClient
}

// New makes a store; presigned URLs use the public endpoint when one is set.
func New(cfg config.Storage) *Store {
	client := func(endpoint string) *s3.Client {
		return s3.New(s3.Options{
			Region:       cfg.Region,
			BaseEndpoint: aws.String(endpoint),
			UsePathStyle: cfg.ForcePathStyle,
			Credentials:  credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, ""),
			// Otherwise the SDK bakes a checksum of an empty body into presigned PUT URLs and the real upload fails.
			RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
			ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
		})
	}
	c := client(cfg.Endpoint)
	signer := c
	if cfg.PublicEndpoint != "" {
		signer = client(cfg.PublicEndpoint)
	}
	return &Store{cfg: cfg, s3: c, signer: s3.NewPresignClient(signer)}
}

// PresignSeconds is how long presigned URLs last.
func (s *Store) PresignSeconds() int { return s.cfg.PresignSeconds }

// EnsureBucket creates the bucket if it does not exist.
func (s *Store) EnsureBucket(ctx context.Context) error {
	if _, err := s.s3.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: &s.cfg.Bucket}); err == nil {
		return nil
	}
	_, err := s.s3.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: &s.cfg.Bucket})
	return err
}

func (s *Store) expires() func(*s3.PresignOptions) {
	return s3.WithPresignExpires(time.Duration(s.cfg.PresignSeconds) * time.Second)
}

// PresignPut is a URL the client PUTs the bytes to.
func (s *Store) PresignPut(ctx context.Context, key, contentType string) (string, error) {
	req, err := s.signer.PresignPutObject(ctx, &s3.PutObjectInput{Bucket: &s.cfg.Bucket, Key: &key, ContentType: &contentType}, s.expires())
	if err != nil {
		return "", err
	}
	return req.URL, nil
}

// PresignGet is a download URL that saves as downloadName.
func (s *Store) PresignGet(ctx context.Context, key, downloadName string) (string, error) {
	safe := strings.NewReplacer(`"`, "_", `\`, "_", "\r", "_", "\n", "_").Replace(downloadName)
	disp := `attachment; filename="` + safe + `"`
	req, err := s.signer.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &s.cfg.Bucket, Key: &key, ResponseContentDisposition: &disp}, s.expires())
	if err != nil {
		return "", err
	}
	return req.URL, nil
}

// Object is what Head reports.
type Object struct {
	Size        int64
	ContentType string
}

// Head returns the object's size and type, or nil if it does not exist.
func (s *Store) Head(ctx context.Context, key string) (*Object, error) {
	out, err := s.s3.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &s.cfg.Bucket, Key: &key})
	if err != nil {
		var ae smithy.APIError
		if errors.As(err, &ae) && (ae.ErrorCode() == "NotFound" || ae.ErrorCode() == "NoSuchKey") {
			return nil, nil
		}
		return nil, err
	}
	o := &Object{Size: aws.ToInt64(out.ContentLength), ContentType: aws.ToString(out.ContentType)}
	return o, nil
}

// Remove deletes an object.
func (s *Store) Remove(ctx context.Context, key string) error {
	_, err := s.s3.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &s.cfg.Bucket, Key: &key})
	return err
}
