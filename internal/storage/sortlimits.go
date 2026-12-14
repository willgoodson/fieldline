package storage

import "sort"

func sortLimits(l []TypeView) {
	sort.Slice(l, func(i, j int) bool { return l[i].ContentType < l[j].ContentType })
}
