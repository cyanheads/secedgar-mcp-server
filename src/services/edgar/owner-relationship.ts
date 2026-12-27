/**
 * @fileoverview How a Form 4 reporting owner's relationship to the issuer is worded.
 * @module services/edgar/owner-relationship
 */

import type { ReportingOwner } from './ownership-parser.js';

/** The relationship boxes of a reporting owner, and the title an officer gives. */
export type OwnerRoles = Pick<
  ReportingOwner,
  'is_director' | 'is_officer' | 'is_other' | 'is_ten_percent_owner' | 'officer_title'
>;

/** Every relationship an owner ticks: "Director, Officer (CEO)", "10% Owner"; "Unknown" when none is. */
export function ownerRelationship(owner: OwnerRoles): string {
  const parts: string[] = [];
  if (owner.is_director) parts.push('Director');
  if (owner.is_officer) {
    parts.push(owner.officer_title ? `Officer (${owner.officer_title})` : 'Officer');
  }
  if (owner.is_ten_percent_owner) parts.push('10% Owner');
  if (owner.is_other) parts.push('Other');
  return parts.join(', ') || 'Unknown';
}
