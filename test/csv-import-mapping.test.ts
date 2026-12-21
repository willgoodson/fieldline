// The job import's CSV reading and column mapping (frontend code, no server).
import { describe, expect, it } from 'vitest';
import { csvCell, parseCsvText, readCell, toCsv } from '../frontend/src/shared/csv.js';
import { guessTargets, planRows } from '../frontend/src/pages/workorders/importJobs.js';

const types = [
  { key: 'drop_install', name: 'Drop install', customFieldSchema: { properties: { drop_length_ft: { type: 'number' }, ont_serial: { type: 'string' } } } },
  { key: 'fiber_cut', name: 'Fiber cut', customFieldSchema: { properties: { fiber_count: { type: 'integer' } } } },
];

describe('CSV', () => {
  it('reads quoted cells with commas, quotes and line breaks, and drops empty rows', () => {
    expect(parseCsvText('﻿a,b,c\r\n1,"two, ""2""","line\nbreak"\r\n\r\n,,\n4,5,6')).toEqual([
      ['a', 'b', 'c'], ['1', 'two, "2"', 'line\nbreak'], ['4', '5', '6'],
    ]);
  });

  it('picks up semicolons and tabs as the separator', () => {
    expect(parseCsvText('a;b\n1;"x;y"')).toEqual([['a', 'b'], ['1', 'x;y']]);
    expect(parseCsvText('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('writes what it reads back, formula guard included', () => {
    const rows = [['Title', 'Note'], ['=SUM(A1)', 'multi\nline, "quoted"'], ['-5', '+1 555']];
    const back = parseCsvText(toCsv(rows)).map((r) => r.map(readCell));
    expect(back).toEqual(rows);
    expect(csvCell('=1')).toBe("'=1");
  });
});

describe('job import mapping', () => {
  const exportHead = ['Number', 'Title', 'Type', 'Stage', 'Priority', 'Address', 'External refs', 'Link', 'Type key', 'Description',
    'Latitude', 'Longitude', 'address.line1', 'address.city', 'customData.drop_length_ft'];

  it('maps the columns of Export CSV by themselves', () => {
    expect(guessTargets(exportHead, types)).toEqual(['number', 'title', '', '', 'priority', '', 'externalRef', '', 'jobType', 'description',
      'latitude', 'longitude', 'address.line1', 'address.city', 'customData.drop_length_ft']);
  });

  it('guesses plain headers, job type names and custom field keys', () => {
    expect(guessTargets(['External ID', 'Job type', 'Title', 'City', 'Address', 'drop_length_ft', 'Whatever', 'Title'], types))
      .toEqual(['externalId', 'jobType', 'title', 'address.city', 'address.line1', 'customData.drop_length_ft', '', '']);
  });

  it('turns rows into import rows, leaving out empty cells', () => {
    const targets = guessTargets(['External ID', 'Job type', 'Title', 'Priority', 'Latitude', 'Longitude', 'City', 'drop_length_ft'], types);
    const plan = planRows([
      ['A-1', 'Drop install', 'Install', 'High', '30.27', '-97.74', 'Austin', '120'],
      ['A-2', 'fiber_cut', '', '', '', '', '', ''],
      ['', 'fiber_cut', 'No id', '', '', '', '', ''],
      ['A-1', 'fiber_cut', 'Again', '', '', '', '', ''],
      ['A-3', 'Splice', 'Bad', 'urgent', '91', '0', '', ''],
    ], targets, 'crm', types);
    expect(plan[0]).toMatchObject({ line: 2, ref: 'crm:A-1', error: '', row: {
      system: 'crm', externalId: 'A-1', jobType: 'drop_install', title: 'Install', priority: 'high',
      location: { type: 'Point', coordinates: [-97.74, 30.27] }, address: { city: 'Austin' }, customData: { drop_length_ft: '120' },
    } });
    expect(plan[1]!.row).toEqual({ system: 'crm', externalId: 'A-2', jobType: 'fiber_cut' });
    expect(plan[2]!.error).toBe('No job number or external ID: rows are matched by one of them.');
    expect(plan[3]!.error).toBe('Same external ref as row 2.');
    expect(plan[4]!.row).toBeNull();
    expect(plan[4]!.error).toMatch(/Unknown job type "Splice".*Priority "urgent".*Latitude 91 must be between -90 and 90/);
  });

  it('matches rows by job number, with or without an external ref', () => {
    const plan = planRows([['job-2026-000007', 'New title', ''], ['JOB-2026-000008', '', 'W-9'], ['JOB-2026-000007', 'Again', ''], ['', 'No key', '']],
      ['number', 'title', 'externalId'], 'crm', types);
    expect(plan[0]!.row).toEqual({ number: 'JOB-2026-000007', title: 'New title' });
    expect(plan[1]!.row).toEqual({ number: 'JOB-2026-000008', system: 'crm', externalId: 'W-9' });
    expect(plan[2]!.error).toBe('Same job number as row 2.');
    expect(plan[3]!.error).toMatch(/^No job number or external ID/);
  });

  it('takes the ref of the chosen system from an External refs column', () => {
    const targets = guessTargets(['External refs', 'Title'], types);
    expect(planRows([['noc:77 crm:C-9', 'T']], targets, 'crm', types)[0]!.row).toMatchObject({ system: 'crm', externalId: 'C-9' });
    expect(planRows([['noc:77 crm:C-9', 'T']], targets, '', types)[0]!.row).toMatchObject({ system: 'noc', externalId: '77' });
    expect(planRows([['noc:77', 'T']], targets, 'crm', types)[0]!.error).toBe('No job number or external ID: rows are matched by one of them.');
  });
});
