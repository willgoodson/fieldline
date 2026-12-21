package webhooks

import "time"

// DescribeError is describeError for other callers that make outbound HTTP requests (inbound integrations that
// check a URL), so a failed request reads the same everywhere in Operations.
func DescribeError(err error, timeout time.Duration) string { return describeError(err, timeout) }

// DescribeStatus is describeStatus for other callers: a non-2xx answer with a short excerpt of its body.
func DescribeStatus(status int, contentType string, body []byte) string {
	return describeStatus(status, contentType, body)
}
