package reports

import (
	"net/http"
	"strconv"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Register mounts /reports/* and /exports/{dataset}. (GET /jobs/{id}/stage-history is served by the jobs package.)
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const scope = "reports:read"
	internal := func(h httpx.HandlerFunc) httpx.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			if err := AssertInternal(httpx.PrincipalOf(r)); err != nil {
				return err
			}
			return h(w, r)
		}
	}

	rt.Get("/reports/sla", internal(func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			From       *string `json:"from"`
			To         *string `json:"to"`
			GroupBy    *string `json:"groupBy"`
			Department *string `json:"department"`
			JobType    *string `json:"jobType"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		from, to, err := Range(q.From, q.To)
		if err != nil {
			return err
		}
		group := "department"
		if q.GroupBy != nil {
			group = *q.GroupBy
		}
		out, err := SLASummary(r.Context(), pool, SLAQuery{From: from, To: to, GroupBy: group, Department: q.Department, JobType: q.JobType})
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}), scope)

	rt.Get("/reports/sla/at-risk", internal(func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			WithinHours *float64 `json:"withinHours"`
			Department  *string  `json:"department"`
			JobType     *string  `json:"jobType"`
			Limit       *int     `json:"limit"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		within := 4.0
		if q.WithinHours != nil {
			within = *q.WithinHours
		}
		out, err := AtRisk(r.Context(), pool, within, q.Department, q.JobType, q.Limit)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}), scope)

	rt.Get("/reports/throughput", internal(func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			From     *string `json:"from"`
			To       *string `json:"to"`
			Interval *string `json:"interval"`
			JobType  *string `json:"jobType"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		from, to, err := Range(q.From, q.To)
		if err != nil {
			return err
		}
		interval := "day"
		if q.Interval != nil {
			interval = *q.Interval
		}
		out, err := Throughput(r.Context(), pool, from, to, interval, q.JobType)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}), scope)

	rt.Get("/exports/{dataset}", internal(func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			After *int64 `json:"after"`
			Limit *int   `json:"limit"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		after, limit := int64(0), 2000
		if q.After != nil {
			after = *q.After
		}
		if q.Limit != nil {
			limit = *q.Limit
		}
		page, err := Export(r.Context(), pool, r.PathValue("dataset"), after, limit)
		if err != nil {
			return err
		}
		body, err := page.NDJSON()
		if err != nil {
			return err
		}
		h := w.Header()
		h.Set("x-next-cursor", strconv.FormatInt(page.NextCursor, 10))
		h.Set("x-has-more", strconv.FormatBool(page.HasMore))
		h.Set("Content-Type", "application/x-ndjson; charset=utf-8")
		h.Set("Content-Length", strconv.Itoa(len(body)))
		_, err = w.Write(body)
		return err
	}), scope)
}
