package storage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"

	"github.com/willgoodson/fieldline/internal/netguard"
)

// S3Config is an S3-compatible bucket. Clients upload and download with presigned URLs.
type S3Config struct {
	Endpoint        string `json:"endpoint"`
	PublicEndpoint  string `json:"publicEndpoint"`
	Region          string `json:"region"`
	Bucket          string `json:"bucket"`
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
	ForcePathStyle  bool   `json:"forcePathStyle"`
	PresignSeconds  int    `json:"presignSeconds"`
}

type s3Backend struct {
	cfg    S3Config
	s3     *s3.Client
	signer *s3.PresignClient
}

func newS3(cfg S3Config) (*s3Backend, error) {
	if cfg.Endpoint == "" || cfg.Bucket == "" {
		return nil, errors.New("endpoint and bucket are required")
	}
	if cfg.Region == "" {
		cfg.Region = "us-east-1"
	}
	if cfg.PresignSeconds <= 0 {
		cfg.PresignSeconds = 900
	}
	// The endpoint is admin-supplied: the server's own requests go through netguard (no link-local or cloud metadata
	// addresses, and no private networks with FIELDLINE_OUTBOUND_PRIVATE=block). Presigned links are for browsers.
	httpClient := awshttp.NewBuildableClient().WithTransportOptions(func(t *http.Transport) {
		guarded := netguard.Transport()
		t.DialContext, t.Proxy = guarded.DialContext, guarded.Proxy
	})
	client := func(endpoint string) *s3.Client {
		return s3.New(s3.Options{
			HTTPClient:   httpClient,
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
	return &s3Backend{cfg: cfg, s3: c, signer: s3.NewPresignClient(signer)}, nil
}

func (s *s3Backend) Kind() string { return S3 }

// Check creates the bucket if it does not exist.
func (s *s3Backend) Check(ctx context.Context) error {
	if _, err := s.s3.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: &s.cfg.Bucket}); err == nil {
		return nil
	}
	_, err := s.s3.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: &s.cfg.Bucket})
	return err
}

func (s *s3Backend) ttl() time.Duration { return time.Duration(s.cfg.PresignSeconds) * time.Second }

func (s *s3Backend) PresignPut(ctx context.Context, key, contentType string) (string, time.Duration, error) {
	req, err := s.signer.PresignPutObject(ctx, &s3.PutObjectInput{Bucket: &s.cfg.Bucket, Key: &key, ContentType: &contentType}, s3.WithPresignExpires(s.ttl()))
	if err != nil {
		return "", 0, err
	}
	return req.URL, s.ttl(), nil
}

func (s *s3Backend) PresignGet(ctx context.Context, key, downloadName string) (string, error) {
	safe := strings.NewReplacer(`"`, "_", `\`, "_", "\r", "_", "\n", "_").Replace(downloadName)
	disp := `attachment; filename="` + safe + `"`
	req, err := s.signer.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &s.cfg.Bucket, Key: &key, ResponseContentDisposition: &disp}, s3.WithPresignExpires(s.ttl()))
	if err != nil {
		return "", err
	}
	return req.URL, nil
}

// Put reads the whole body first: the server only calls it for small files (the connection test); real uploads go
// straight to the bucket through PresignPut.
func (s *s3Backend) Put(ctx context.Context, key string, r io.Reader, _ int64, contentType string) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	in := &s3.PutObjectInput{Bucket: &s.cfg.Bucket, Key: &key, Body: bytes.NewReader(b)}
	if contentType != "" {
		in.ContentType = &contentType
	}
	_, err = s.s3.PutObject(ctx, in)
	return err
}

func notFound(err error) bool {
	var ae smithy.APIError
	return errors.As(err, &ae) && (ae.ErrorCode() == "NotFound" || ae.ErrorCode() == "NoSuchKey")
}

func (s *s3Backend) Open(ctx context.Context, key string) (io.ReadCloser, *Object, error) {
	out, err := s.s3.GetObject(ctx, &s3.GetObjectInput{Bucket: &s.cfg.Bucket, Key: &key})
	if err != nil {
		if notFound(err) {
			return nil, nil, ErrNotFound
		}
		return nil, nil, err
	}
	return out.Body, &Object{Size: aws.ToInt64(out.ContentLength), ContentType: aws.ToString(out.ContentType)}, nil
}

func (s *s3Backend) Stat(ctx context.Context, key string) (*Object, error) {
	out, err := s.s3.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &s.cfg.Bucket, Key: &key})
	if err != nil {
		if notFound(err) {
			return nil, nil
		}
		return nil, err
	}
	return &Object{Size: aws.ToInt64(out.ContentLength), ContentType: aws.ToString(out.ContentType)}, nil
}

func (s *s3Backend) Remove(ctx context.Context, key string) error {
	_, err := s.s3.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &s.cfg.Bucket, Key: &key})
	return err
}
