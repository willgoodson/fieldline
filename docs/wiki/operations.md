# Operations

Page: `/ops/`. Each tab needs a permission. A tab you lack is hidden.

| Tab | Permission |
|---|---|
| **SLA** | `reports:read` |
| **Inbound integrations** | `integrations:manage` |
| **Outbound webhooks** | `webhooks:manage` |
| **Action targets** | `admin:config` |
| **File storage** | `admin:config` |

**Refresh** reloads the open tab. Contractors can't use this page.

## Watch SLAs

The **SLA** tab updates every minute.

**Due soon or overdue** lists open work whose stage SLA runs out in the window. Pick **Within** 2 h, 8 h, 24 h or 3 days. Most urgent is first. Jobs on hold have a stopped clock and are listed last. Select a job number to open it on the board.

**Performance** summarizes finished stage stints. Pick **Last** 7, 30 or 90 days, and group **by** department, stage or job type. Columns are stints, breached, breach rate, median working time, 90th percentile and average on hold. Working time leaves out time on hold. Breach rate counts only stages that have an SLA.

An SLA is set per stage, in hours. See [Workflows and forms](workflows-and-forms.md).

## Choose file storage

The **File storage** tab sets where photos and documents are kept. Files stored earlier stay where they are and stay available after a switch.

1. Open **File storage**.
2. Under **Store new files in**, pick a back-end.
3. Fill in its settings.
4. Select **Test connection**.
5. Select **Save changes**.

**Test connection** writes, reads back and deletes a small file. Saving a different back-end runs the same test first. Credentials are stored encrypted and never shown again.

### Local disk

The server keeps files in a folder. Set **Folder on the server**, for example `./data/files`. Files go through the server.

### S3-compatible

For AWS S3, MinIO, SeaweedFS, Cloudflare R2 and similar. Phones and browsers upload to the bucket directly with short-lived links.

Set **Endpoint**, **Bucket**, **Access key ID**, **Secret access key**, **Region** and **Link lifetime (seconds)**. Set **Public endpoint** only if browsers reach the bucket at a different address. Tick **Path-style addressing** for MinIO, SeaweedFS and most self-hosted servers.

The bucket needs a CORS rule that allows PUT from the app's address.

### FTP / FTPS

The server streams every upload and download. Set **Host**, **Port**, **User**, **Password** and **Folder**. Pick **Encryption**: **None (plain FTP)**, **FTPS, explicit (AUTH TLS)** or **FTPS, implicit (TLS port)**. Tick **Accept a self-signed certificate** if needed.

**Accepted photos and documents** lists each type and its size limit. The server checks the file's content, not only its name.

## Receive work from another system

An inbound integration lets a system such as a BSS, 811 center or GIS send signed messages. It acts through its own service client, so its changes are audited.

1. Open **Inbound integrations**.
2. Select **Add integration…**.
3. Pick an **Adapter**.
4. Enter a **Name** and a **Key**. The key is part of the inbound URL.
5. Edit the **Adapter config (JSON)** if needed, for example which job type an order creates.
6. Select **Add integration**.
7. Copy the secret. It is shown once. Select **I have saved the secret**.
8. Select **Copy inbound URL** and give the sender the URL and secret.

The list shows each integration with counts for processed, ignored and failed messages in the last 24 hours. Select one to see its messages.

- **Show** filters by **All messages**, **Failed**, **Processed** or **Ignored**.
- Select a row to see the payload and the error.
- **Replay message** retries one failed message. **Replay all failed…** retries all.

Other buttons: **Edit integration…**, **Rotate secret…** (the old one stops at once), **Deactivate integration…**, **Activate integration** and **Delete integration…**. An integration that received a message can only be deactivated.

## Send events to another system

A webhook subscription pushes events to a URL.

1. Open **Outbound webhooks**.
2. Select **Add subscription…**.
3. Enter a **Name** and **URL**.
4. In **Event types**, type types separated by commas, such as `job.*, task.completed`. Or open **Pick from the list**. `*` matches everything.
5. Under **Payload**, keep the CloudEvent default, or pick a transform. Transform config is JSON.
6. Select **Add subscription**.
7. Copy the signing secret. It is shown once.

On a subscription: **Send test event**, **Edit subscription…**, **Pause subscription**, **Resume subscription**, **Delete subscription…** and **Retry dead deliveries**. The card shows delivery health.

Deliveries are signed with Standard Webhooks headers and retried. Receivers should de-duplicate on `webhook-id`.

## Set up action targets

Workflows name a target by key in their **Send to…** and **Notify people** actions. A target says where that key delivers.

1. Open **Action targets**.
2. Select **Add target…**.
3. Enter the **Key** that workflows use, a **Name** and the **URL**.
4. Pick a **Payload** transform if the receiver needs one.
5. Select **Add target**.
6. Copy the signing secret.

If a published workflow uses a key with no target, a warning lists it. Select **Set up target…** beside it. Until a target exists, those sends are only recorded in the job's history.

On a target: **Edit target…**, **Pause target**, **Resume target**, **Send test event** and **Delete target…**.
