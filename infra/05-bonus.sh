#!/usr/bin/env bash
# Bonus - post-quantum key, S3 site images and the Lambda alert. Safe to run twice.
#
#   ALERT_EMAIL=you@example.com ./05-bonus.sh   # without it, subscribe later in the SNS console
#
# Run it BEFORE the release that contains the bonus code, so the deploy finds the key.
set -euo pipefail
cd "$(dirname "$0")"
source ./00-vars.sh
ALERT_EMAIL="${ALERT_EMAIL:-}"
BUCKET="ride-assets-$ACCOUNT_ID"
TMP="$(mktemp -d)"
VPC=$(vpc_id)
[ "$VPC" != "None" ] || { echo "Run ./02-network.sh first."; exit 1; }

say "Post-quantum key seed -> Parameter Store (SecureString, never printed)"
if aws ssm get-parameter --name /ride/server/pq-seed >/dev/null 2>&1; then
  echo "/ride/server/pq-seed already exists"
else
  aws ssm put-parameter --name /ride/server/pq-seed --type SecureString \
    --value "$(openssl rand -hex 64)" --tags "Key=Project,Value=$PROJECT" >/dev/null
  echo "/ride/server/pq-seed created"
fi
# Only the server tier may read the key (the jump role already denies /ride/*).
cat > "$TMP/deny.json" <<EOF
{ "Version": "2012-10-17", "Statement": [ { "Sid": "NoPostQuantumKey", "Effect": "Deny",
  "Action": ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath", "ssm:GetParameterHistory"],
  "Resource": "arn:aws:ssm:$AWS_REGION:$ACCOUNT_ID:parameter/ride/server/*" } ] }
EOF
for role in ride-client-role ride-db-role; do
  aws iam put-role-policy --role-name "$role" --policy-name ride-no-pq-key --policy-document "file://$TMP/deny.json"
  echo "$role is denied the key"
done

say "S3 gateway endpoint (free): a private path from the public subnet to S3"
VPCE=$(aws ec2 describe-vpc-endpoints --filters "Name=tag:Name,Values=ride-s3" "Name=vpc-id,Values=$VPC" \
  --query 'VpcEndpoints[0].VpcEndpointId' --output text)
if [ "$VPCE" = "None" ]; then
  RTB=$(aws ec2 describe-route-tables --filters "Name=tag:Name,Values=ride-public-rt" "Name=vpc-id,Values=$VPC" \
    --query 'RouteTables[0].RouteTableId' --output text)
  VPCE=$(aws ec2 create-vpc-endpoint --vpc-id "$VPC" --service-name "com.amazonaws.$AWS_REGION.s3" \
    --route-table-ids "$RTB" --tag-specifications "$(tags vpc-endpoint ride-s3)" \
    --query VpcEndpoint.VpcEndpointId --output text)
fi
echo "$VPCE"

say "S3 bucket for the site images (all public access blocked)"
if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  if [ "$AWS_REGION" = us-east-1 ]; then
    aws s3api create-bucket --bucket "$BUCKET" >/dev/null
  else
    aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$AWS_REGION" >/dev/null
  fi
fi
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-tagging --bucket "$BUCKET" --tagging "TagSet=[{Key=Project,Value=$PROJECT}]"
cat > "$TMP/bucket.json" <<EOF
{ "Version": "2012-10-17", "Statement": [ { "Sid": "ReadImagesFromOurVpcOnly", "Effect": "Allow",
  "Principal": "*", "Action": "s3:GetObject", "Resource": "arn:aws:s3:::$BUCKET/assets/*",
  "Condition": { "StringEquals": { "aws:SourceVpce": "$VPCE" } } } ] }
EOF
aws s3api put-bucket-policy --bucket "$BUCKET" --policy "file://$TMP/bucket.json"
aws s3 cp ../assets/ "s3://$BUCKET/assets/" --recursive --exclude '*' --include '*.svg' \
  --content-type image/svg+xml --cache-control 'max-age=300'

say "SNS topic + email subscription"
TOPIC=$(aws sns create-topic --name ride-alerts --tags "Key=Project,Value=$PROJECT" --query TopicArn --output text)
if [ -z "$ALERT_EMAIL" ]; then
  echo "no ALERT_EMAIL given: add one in SNS -> ride-alerts -> Create subscription"
else
KNOWN=$(aws sns list-subscriptions-by-topic --topic-arn "$TOPIC" --query "Subscriptions[?Endpoint=='$ALERT_EMAIL'].Endpoint" --output text)
if [ -z "$KNOWN" ]; then
  aws sns subscribe --topic-arn "$TOPIC" --protocol email --notification-endpoint "$ALERT_EMAIL" >/dev/null
  echo "confirmation email sent: open it and click Confirm subscription"
else echo "already subscribed"; fi
fi

say "Lambda function ride-alert"
aws logs create-log-group --log-group-name /aws/lambda/ride-alert --tags "Project=$PROJECT" 2>/dev/null || true
aws logs put-retention-policy --log-group-name /aws/lambda/ride-alert --retention-in-days 7
cat > "$TMP/trust.json" <<'EOF'
{ "Version": "2012-10-17", "Statement": [ { "Effect": "Allow", "Principal": { "Service": "lambda.amazonaws.com" }, "Action": "sts:AssumeRole" } ] }
EOF
if ! aws iam get-role --role-name ride-alert-role >/dev/null 2>&1; then
  aws iam create-role --role-name ride-alert-role --assume-role-policy-document "file://$TMP/trust.json" \
    --tags "Key=Project,Value=$PROJECT" >/dev/null
  aws iam wait role-exists --role-name ride-alert-role
  sleep 10 # a new role needs a moment before Lambda can use it
fi
cat > "$TMP/role.json" <<EOF
{ "Version": "2012-10-17", "Statement": [
  { "Effect": "Allow", "Action": "sns:Publish", "Resource": "$TOPIC" },
  { "Effect": "Allow", "Action": ["logs:CreateLogStream", "logs:PutLogEvents"], "Resource": "arn:aws:logs:$AWS_REGION:$ACCOUNT_ID:log-group:/aws/lambda/ride-alert:*" } ] }
EOF
aws iam put-role-policy --role-name ride-alert-role --policy-name ride-alert --policy-document "file://$TMP/role.json"
(cd lambda && python3 -m zipfile -c "$TMP/alert.zip" alert.py)
if aws lambda get-function --function-name ride-alert >/dev/null 2>&1; then
  aws lambda update-function-code --function-name ride-alert --zip-file "fileb://$TMP/alert.zip" >/dev/null
  aws lambda wait function-updated-v2 --function-name ride-alert
else
  aws lambda create-function --function-name ride-alert --runtime python3.13 --handler alert.handler \
    --role "arn:aws:iam::$ACCOUNT_ID:role/ride-alert-role" --timeout 10 --memory-size 128 \
    --environment "Variables={TOPIC_ARN=$TOPIC}" --tags "Project=$PROJECT" --zip-file "fileb://$TMP/alert.zip" >/dev/null
  aws lambda wait function-active-v2 --function-name ride-alert
fi
aws lambda add-permission --function-name ride-alert --statement-id ride-server-logs --action lambda:InvokeFunction \
  --principal logs.amazonaws.com --source-account "$ACCOUNT_ID" \
  --source-arn "arn:aws:logs:$AWS_REGION:$ACCOUNT_ID:log-group:/ride/server:*" >/dev/null 2>&1 || true
aws logs put-subscription-filter --log-group-name /ride/server --filter-name ride-alert \
  --filter-pattern '{ ($.level = "error") || ($.msg = "map circuit opened") }' \
  --destination-arn "arn:aws:lambda:$AWS_REGION:$ACCOUNT_ID:function:ride-alert"
rm -rf "$TMP"

say "Bonus resources ready"
echo "Next: confirm the email subscription, then release the bonus code."
echo "Test: /admin -> Simulate map outage -> three estimates -> an alert email arrives."
