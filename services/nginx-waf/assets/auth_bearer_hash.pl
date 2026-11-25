# hdc nginx-waf — map Authorization to a short SHA-256 fingerprint for limit_req.
# The raw bearer token is never written to nginx logs or this variable's purpose-built key.
package hdc_auth_bearer_hash;
use strict;
use warnings;
use Digest::SHA qw(sha256_hex);

sub key {
  my ($r) = @_;
  my $auth = $r->header_in("Authorization");
  if (!defined $auth || $auth eq "") {
    my $ip = $r->variable("binary_remote_addr");
    $ip = $r->remote_addr if !defined $ip || $ip eq "";
    $ip = "unknown" if !defined $ip || $ip eq "";
    return "anon:$ip";
  }
  return "auth:" . substr(sha256_hex($auth), 0, 32);
}

1;
